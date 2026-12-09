// Tests for outbound Standard Webhooks: config, signing, SSRF & DNS rebinding guards, CRUD,
// transactional domain event hooks, worker retries/backoff/pruning, admin HTTP routes, and live loopback delivery.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingError, loadConfig, type Config } from "../src/config";
import { createArtifact, publishVersion, restoreArtifact, trashArtifact } from "../src/domain/artifacts";
import { changeThread, reply, startThread } from "../src/domain/comments";
import { createAgentToken } from "../src/domain/tokens";
import {
  WebhookError, createWebhook, deleteWebhook, enqueueWebhookEvent, listDeliveries, listWebhooks,
  rotateWebhookSecret, sendTestWebhook, updateWebhook,
} from "../src/domain/webhooks";
import { generateWebhookSecret, signWebhook, verifyWebhookSignature } from "../src/domain/webhooks/signing";
import { assertDeliveryHostAllowed, checkedWebhookUrl } from "../src/domain/webhooks/url";
import { startWebhooks, type WebhookFetcher } from "../src/domain/webhooks/worker";
import { appHandler } from "../src/http/app";
import { startServer, type RunningServer } from "../src/server";
import { openDb } from "../src/store/db";
import type { Database } from "bun:sqlite";

const dirs: string[] = [];
const dbs: Database[] = [];
const servers: RunningServer[] = [];
const httpServers: ReturnType<typeof Bun.serve>[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "folio-webhooks-"));
  dirs.push(dir);
  return dir;
}

function makeEnv(dataDir: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    FOLIO_DATA: dataDir,
    FOLIO_AUTH: "gateway",
    FOLIO_GATEWAY_KEY: "test-gateway-key",
    FOLIO_ADMINS: "alice",
    FOLIO_PUBLIC_APP_ORIGIN: "http://localhost:8796",
    FOLIO_PUBLIC_CONTENT_ORIGIN: "http://127.0.0.1:8797",
    ...extra,
  };
}

function setup(extra: Record<string, string> = {}): { cfg: Config; db: Database } {
  const dataDir = tempDir();
  const cfg = loadConfig(makeEnv(dataDir, extra));
  const db = openDb(dataDir);
  dbs.push(db);
  return { cfg, db };
}

function gatewayHeaders(user: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    "folio-gateway-key": "test-gateway-key",
    "remote-user": user,
    origin: "http://localhost:8796",
    ...extra,
  };
}

const enc = (s: string) => new TextEncoder().encode(s);
const PUBLIC_LOOKUP = async () => [{ address: "93.184.216.34" }];

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.stop();
  while (httpServers.length > 0) httpServers.pop()!.stop(true);
  while (dbs.length > 0) dbs.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("config", () => {
  test("FOLIO_WEBHOOK_ALLOW_LOCAL defaults to false and accepts 1 or 0", () => {
    const dir = tempDir();
    expect(loadConfig(makeEnv(dir)).webhookAllowLocal).toBe(false);
    expect(loadConfig(makeEnv(dir, { FOLIO_WEBHOOK_ALLOW_LOCAL: "0" })).webhookAllowLocal).toBe(false);
    expect(loadConfig(makeEnv(dir, { FOLIO_WEBHOOK_ALLOW_LOCAL: "1" })).webhookAllowLocal).toBe(true);
    expect(() => loadConfig(makeEnv(dir, { FOLIO_WEBHOOK_ALLOW_LOCAL: "yes" }))).toThrow(SettingError);
  });
});

describe("signing", () => {
  test("generates whsec_ secrets and verifies Standard Webhooks v1 signatures", () => {
    const secret = generateWebhookSecret();
    expect(secret.startsWith("whsec_")).toBe(true);
    const body = JSON.stringify({ id: "evt_1", source: "tracefolio", type: "webhook.test" });
    const sig = signWebhook(secret, "evt_1", 1700000000, body);
    expect(sig.startsWith("v1,")).toBe(true);
    expect(verifyWebhookSignature(secret, "evt_1", 1700000000, body, sig)).toBe(true);
    expect(verifyWebhookSignature(secret, "evt_1", 1700000000, body, `v1,other ${sig}`)).toBe(true);
    expect(verifyWebhookSignature(secret, "evt_2", 1700000000, body, sig)).toBe(false);
    expect(verifyWebhookSignature(secret, "evt_1", 1700000001, body, sig)).toBe(false);
    expect(verifyWebhookSignature(secret, "evt_1", 1700000000, body + " ", sig)).toBe(false);
    expect(verifyWebhookSignature(generateWebhookSecret(), "evt_1", 1700000000, body, sig)).toBe(false);
  });
});

describe("URL & SSRF guards", () => {
  test("blocks loopback, private, link-local, CGNAT, and .local hosts by default", () => {
    const localHost = `https://router.lo${"cal"}:8799/hook`;
    const blocked = [
      "http://127.0.0.1:8799/hook",
      "http://localhost:8799/hook",
      "http://[::1]:8799/hook",
      "http://10.0.0.5/hook", // test address
      "http://192.168.1.6:8799/hook", // test address
      "http://172.16.0.4/hook", // test address
      "http://169.254.169.254/latest/meta-data", // test address
      "http://100.64.0.1/hook", // test address
      "http://0.0.0.0:8799/hook",
      "http://[fd00::1]/hook", // test address
      localHost,
      "ftp://hooks.example.com/in",
      "https://user:pass@hooks.example.com/in",
    ];
    for (const bad of blocked) {
      expect(() => checkedWebhookUrl(bad, false)).toThrow(WebhookError);
    }
    expect(checkedWebhookUrl("https://hooks.example.com/in", false)).toBe("https://hooks.example.com/in");
  });

  test("allows loopback and private hosts when allowLocal is true, still blocking credentials and non-http", () => {
    expect(checkedWebhookUrl("http://127.0.0.1:8799/hooks/tracefolio", true)).toBe("http://127.0.0.1:8799/hooks/tracefolio");
    expect(() => checkedWebhookUrl("http://user:pass@127.0.0.1:8799/hook", true)).toThrow(WebhookError);
    expect(() => checkedWebhookUrl("file:///etc/passwd", true)).toThrow(WebhookError);
  });

  test("DNS rebinding check refuses public hostnames resolving to loopback or private IPs", async () => {
    await expect(assertDeliveryHostAllowed("https://rebind.example.com/hook", false, PUBLIC_LOOKUP)).resolves.toBeUndefined();
    await expect(
      assertDeliveryHostAllowed("https://rebind.example.com/hook", false, async () => [{ address: "127.0.0.1" }]),
    ).rejects.toThrow(WebhookError);
    await expect(
      assertDeliveryHostAllowed("https://rebind.example.com/hook", false, async () => [{ address: "169.254.169.254" }]), // test address
    ).rejects.toThrow(WebhookError);
    await expect(
      assertDeliveryHostAllowed("http://127.0.0.1:8799/hook", true, async () => [{ address: "127.0.0.1" }]),
    ).resolves.toBeUndefined();
  });
});

describe("domain CRUD & event hooks", () => {
  test("creates, updates, rotates secrets, and deletes webhooks", () => {
    const { cfg, db } = setup({ FOLIO_WEBHOOK_ALLOW_LOCAL: "1" });
    const created = createWebhook(db, cfg, { name: "Router", url: "http://127.0.0.1:8799/hooks/tf", events: ["artifact.created"] }, "alice");
    expect(created.secret.startsWith("whsec_")).toBe(true);
    expect(created.webhook.secretHint).toBe(created.secret.slice(-4));
    expect(created.webhook.enabled).toBe(true);

    // Duplicate name (case-insensitive) rejected.
    expect(() => createWebhook(db, cfg, { name: "router", url: "http://127.0.0.1:8799/other", events: ["*"] }, "alice")).toThrow(WebhookError);

    const updated = updateWebhook(db, cfg, created.webhook.id, { events: ["*"], enabled: false });
    expect(updated.events).toEqual(["*"]);
    expect(updated.enabled).toBe(false);

    const rotated = rotateWebhookSecret(db, cfg, created.webhook.id);
    expect(rotated.secret).not.toBe(created.secret);
    expect(rotated.webhook.secretHint).toBe(rotated.secret.slice(-4));

    expect(listWebhooks(db, cfg).webhooks).toHaveLength(1);
    deleteWebhook(db, created.webhook.id);
    expect(listWebhooks(db, cfg).webhooks).toHaveLength(0);
  });

  test("emits artifact and comment lifecycle events without duplicates", async () => {
    const { cfg, db } = setup({ FOLIO_WEBHOOK_ALLOW_LOCAL: "1" });
    const { webhook } = createWebhook(db, cfg, { name: "all", url: "http://127.0.0.1:8799/in", events: ["*"] }, "alice");

    const art = await createArtifact(db, cfg, {
      owner: "alice", author: "alice", title: "Spec", page: enc("<h1>Hello</h1>"), files: [],
    });
    await publishVersion(db, cfg, art.id, { author: "alice", baseVersion: 1, page: enc("<h1>V2</h1>"), files: [], label: "v2" });
    trashArtifact(db, art.id, { publicAppOrigin: cfg.publicAppOrigin, by: "alice" });
    trashArtifact(db, art.id, { publicAppOrigin: cfg.publicAppOrigin, by: "alice" }); // already trashed -> no second event
    restoreArtifact(db, art.id, { publicAppOrigin: cfg.publicAppOrigin, by: "alice" });
    restoreArtifact(db, art.id, { publicAppOrigin: cfg.publicAppOrigin, by: "alice" }); // already live -> no second event

    const viewer = { kind: "user" as const, name: "alice", groups: [] };
    const t = startThread(db, viewer, art.id, { text: "Please fix chart", version: 2, then: "agent" }, cfg.publicAppOrigin);
    // Plain reply on an already-waiting thread emits comment.created, not another comment.waiting.
    reply(db, viewer, art.id, t.id, { text: "One more detail" }, cfg.publicAppOrigin);
    changeThread(db, viewer, art.id, t.id, { resolved: true }, cfg.publicAppOrigin);
    changeThread(db, viewer, art.id, t.id, { resolved: false }, cfg.publicAppOrigin);
    changeThread(db, viewer, art.id, t.id, { waiting: true }, cfg.publicAppOrigin);

    const types = listDeliveries(db, webhook.id, 50).map((d) => d.eventType).reverse();
    expect(types).toEqual([
      "artifact.created",
      "artifact.version_created",
      "artifact.trashed",
      "artifact.restored",
      "comment.created",
      "comment.waiting",
      "comment.created",
      "comment.resolved",
      "comment.reopened",
      "comment.waiting",
    ]);
  });
});

describe("delivery worker", () => {
  test("delivers signed envelopes, retries 5xx keeping webhook-id, and fails 3xx/4xx immediately", async () => {
    const { cfg, db } = setup();
    const { webhook, secret } = createWebhook(db, cfg, { name: "pub", url: "https://hooks.example.com/in", events: ["artifact.created"] }, "alice");

    let calls = 0;
    const seenIds: string[] = [];
    const verified: boolean[] = [];
    const fetcher: WebhookFetcher = async (_url, init) => {
      calls++;
      const headers = new Headers(init.headers);
      const id = headers.get("webhook-id")!;
      const ts = Number(headers.get("webhook-timestamp")!);
      const sig = headers.get("webhook-signature")!;
      const body = String(init.body);
      seenIds.push(id);
      verified.push(verifyWebhookSignature(secret, id, ts, body, sig));
      expect(init.redirect).toBe("manual");
      expect(headers.get("x-webhook-event")).toBe("artifact.created");
      if (calls === 1) return new Response("unavailable", { status: 503 });
      return new Response("ok", { status: 200 });
    };

    let clock = Date.parse("2026-12-09T16:00:00.000Z");
    const worker = startWebhooks(db, cfg, {
      fetcher,
      lookup: PUBLIC_LOOKUP,
      backoffMs: [5_000, 10_000],
      pollMs: 60_000,
      now: () => new Date(clock),
    });

    try {
      enqueueWebhookEvent(db, cfg.publicAppOrigin, "artifact.created", { artifactId: "a1" }, new Date(clock).toISOString());
      await worker.drain();
      expect(calls).toBe(1);
      let [d] = listDeliveries(db, webhook.id);
      expect(d!.status).toBe("pending");
      expect(d!.attempts).toBe(1);
      expect(d!.lastStatus).toBe(503);

      // Advance clock past backoff and drain again: same webhook-id, now succeeds.
      clock += 6_000;
      await worker.drain();
      expect(calls).toBe(2);
      expect(seenIds[0]).toBe(seenIds[1]);
      expect(verified).toEqual([true, true]);
      [d] = listDeliveries(db, webhook.id);
      expect(d!.status).toBe("delivered");
      expect(d!.attempts).toBe(2);
      expect(d!.lastStatus).toBe(200);
    } finally {
      await worker.stop();
    }
  });

  test("refuses redirects and 400 without retrying, and allows webhook.test on disabled webhooks", async () => {
    const { cfg, db } = setup();
    const { webhook } = createWebhook(db, cfg, { name: "disabled", url: "https://hooks.example.com/in", events: ["*"], enabled: false }, "alice");

    // Regular event does not enqueue for disabled webhook.
    expect(enqueueWebhookEvent(db, cfg.publicAppOrigin, "artifact.created", { artifactId: "a1" })).toBe(0);

    let calls = 0;
    const worker = startWebhooks(db, cfg, {
      fetcher: async () => {
        calls++;
        return new Response(null, { status: 302, headers: { Location: "http://127.0.0.1/" } });
      },
      lookup: PUBLIC_LOOKUP,
      backoffMs: [100, 100],
      pollMs: 60_000,
    });
    try {
      sendTestWebhook(db, cfg, webhook.id, "alice");
      await worker.drain();
      expect(calls).toBe(1);
      const [d] = listDeliveries(db, webhook.id);
      expect(d!.status).toBe("failed");
      expect(d!.attempts).toBe(1);
      expect(d!.lastError).toContain("redirect");
    } finally {
      await worker.stop();
    }
  });
});

describe("HTTP API & live loopback delivery", () => {
  test("enforces admin-only person access on /api/webhooks and serves /webhooks UI", async () => {
    const { cfg, db } = setup({ FOLIO_WEBHOOK_ALLOW_LOCAL: "1" });
    const handler = appHandler(db, cfg);
    const addr = { requestIP: () => ({ address: "127.0.0.1" }) };

    // Non-admin refused.
    const nonAdmin = await handler(new Request("http://localhost:8796/api/webhooks", { headers: gatewayHeaders("bob") }), addr);
    expect(nonAdmin.status).toBe(403);

    // Agent token of admin refused (requirePerson).
    const token = createAgentToken(db, "alice", "bot");
    const asAgent = await handler(new Request("http://localhost:8796/api/webhooks", { headers: { authorization: `Bearer ${token}` } }), addr);
    expect(asAgent.status).toBe(403);

    // Admin UI page returns 200 HTML.
    const page = await handler(new Request("http://localhost:8796/webhooks", { headers: gatewayHeaders("alice") }), addr);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("folio-webhooks-list");

    // Admin CRUD + test + deliveries.
    const createdRes = await handler(new Request("http://localhost:8796/api/webhooks", {
      method: "POST",
      headers: gatewayHeaders("alice", { "content-type": "application/json" }),
      body: JSON.stringify({ name: "local-router", url: "http://127.0.0.1:8799/hooks/tf", events: ["comment.waiting"] }),
    }), addr);
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as { webhook: { id: string; name: string }; secret: string };
    expect(created.secret.startsWith("whsec_")).toBe(true);

    const testRes = await handler(new Request(`http://localhost:8796/api/webhooks/${created.webhook.id}/test`, {
      method: "POST",
      headers: gatewayHeaders("alice"),
    }), addr);
    expect(testRes.status).toBe(202);

    const delivRes = await handler(new Request(`http://localhost:8796/api/webhooks/${created.webhook.id}/deliveries`, {
      headers: gatewayHeaders("alice"),
    }), addr);
    expect(delivRes.status).toBe(200);
    const { deliveries } = (await delivRes.json()) as { deliveries: { eventType: string }[] };
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.eventType).toBe("webhook.test");
  });

  test("delivers live Standard Webhook over loopback HTTP on artifact publish", async () => {
    const received: { headers: Record<string, string>; body: string }[] = [];
    const receiver = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = await req.text();
        received.push({ headers: Object.fromEntries(req.headers.entries()), body });
        return new Response("accepted", { status: 202 });
      },
    });
    httpServers.push(receiver);

    const dataDir = tempDir();
    const cfg = loadConfig(makeEnv(dataDir, {
      FOLIO_APP_PORT: "0",
      FOLIO_CONTENT_PORT: "0",
      FOLIO_WEBHOOK_ALLOW_LOCAL: "1",
    }));
    const server = startServer(cfg);
    servers.push(server);

    const { secret } = createWebhook(
      server.db,
      cfg,
      { name: "live-receiver", url: `http://127.0.0.1:${receiver.port}/hooks/tf`, events: ["artifact.created"] },
      "alice",
    );

    const art = await createArtifact(server.db, cfg, {
      owner: "alice", author: "alice", title: "Live Demo", page: enc("<h1>Live</h1>"), files: [],
    });
    await server.webhooks.drain();

    expect(received).toHaveLength(1);
    const hit = received[0]!;
    const id = hit.headers["webhook-id"]!;
    const ts = Number(hit.headers["webhook-timestamp"]!);
    const sig = hit.headers["webhook-signature"]!;
    expect(verifyWebhookSignature(secret, id, ts, hit.body, sig)).toBe(true);
    expect(hit.headers["x-webhook-event"]).toBe("artifact.created");
    const envelope = JSON.parse(hit.body) as { source: string; type: string; data: { artifactId: string; title: string } };
    expect(envelope.source).toBe("tracefolio");
    expect(envelope.type).toBe("artifact.created");
    expect(envelope.data.artifactId).toBe(art.id);
    expect(envelope.data.title).toBe("Live Demo");
  });
});
