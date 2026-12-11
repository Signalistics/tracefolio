// Unit + HTTP integration tests for Phase 4 Part 1: capability consent store, permissions API,
// content Permissions-Policy header, and the `sample` LLM capability (non-streaming, SSE streaming,
// tier/vision routing, concurrency cap, key redaction, and live revocation mid-stream).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatch, initFor, serveList } from "../src/bridge/dispatch";
import { loadConfig } from "../src/config";
import { createAccount, setPassword, updateAccount } from "../src/domain/accounts";
import { createArtifact, publishVersion } from "../src/domain/artifacts";
import { setGrants } from "../src/domain/access";
import { addInstanceProvider } from "../src/domain/models/providers";
import { setChoice, setDefaultChoice } from "../src/domain/models/roles";
import { getConsent, listConsentPermissions, setConsent } from "../src/domain/permissions";
import { SAMPLE_LIMITS, SampleError, parseSampleRequest } from "../src/domain/sample";
import { createAgentToken } from "../src/domain/tokens";
import type { Viewer } from "../src/domain/identity";
import type { RunningServer } from "../src/server";
import { start, startQuietServer, stop } from "./support/servers";

const BOB: Record<string, string> = { "Folio-Gateway-Key": "k", "Remote-User": "bob", "Remote-Groups": "admins" };
const ALICE: Record<string, string> = { "Folio-Gateway-Key": "k", "Remote-User": "alice" };
const bobViewer: Viewer = { kind: "user", name: "bob", groups: ["admins"] };
const aliceViewer: Viewer = { kind: "user", name: "alice", groups: [] };

type MockCall = { body: any; auth: string | null };

function startMockProvider(opts: {
  reply?: string;
  chunks?: string[];
  delayMs?: number;
  failStatus?: number;
  failBody?: string;
  onRequest?: (call: MockCall, req: Request) => Response | Promise<Response> | void;
} = {}) {
  const calls: MockCall[] = [];
  let aborted = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({ data: [{ id: "main-model" }, { id: "fast-model" }, { id: "think-model" }, { id: "vision-model" }] });
      }
      if (url.pathname !== "/v1/chat/completions") return new Response("not found", { status: 404 });
      const body = await req.json();
      const entry: MockCall = { body, auth: req.headers.get("authorization") };
      calls.push(entry);
      const custom = await opts.onRequest?.(entry, req);
      if (custom) return custom;
      if (opts.failStatus) {
        return new Response(opts.failBody ?? "provider failure", { status: opts.failStatus });
      }
      if (body.stream) {
        const chunks = opts.chunks ?? ["Hel", "lo", " world"];
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            req.signal.addEventListener("abort", () => {
              aborted++;
              try {
                controller.close();
              } catch {}
            });
            for (const c of chunks) {
              if (req.signal.aborted) return;
              if (opts.delayMs) await Bun.sleep(opts.delayMs);
              if (req.signal.aborted) return;
              controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`));
            }
            if (req.signal.aborted) return;
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`));
            controller.enqueue(enc.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
      }
      if (opts.delayMs) await Bun.sleep(opts.delayMs);
      return Response.json({
        choices: [{ message: { content: opts.reply ?? "hello from model" }, finish_reason: "stop" }],
      });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    calls,
    aborted: () => aborted,
    stop: () => server.stop(true),
  };
}

describe("parseSampleRequest validation", () => {
  const expectInvalid = (raw: unknown, fragment: string) => {
    try {
      parseSampleRequest(raw);
    } catch (err) {
      expect(err).toBeInstanceOf(SampleError);
      expect((err as SampleError).code).toBe("invalid_argument");
      expect((err as SampleError).message).toContain(fragment);
      return;
    }
    throw new Error(`expected invalid_argument (${fragment}) for ${JSON.stringify(raw)}`);
  };

  test("accepts prompt, messages, tiers, images, maxTokens, temperature, stream", () => {
    const p1 = parseSampleRequest({ prompt: "Hi", system: "Be brief", modelTier: "quick", maxTokens: 128, temperature: 0.4, stream: true });
    expect(p1).toEqual({
      messages: [{ role: "system", text: "Be brief" }, { role: "user", text: "Hi" }],
      slot: "smol",
      maxTokens: 128,
      temperature: 0.4,
      stream: true,
    });

    const p2 = parseSampleRequest({
      messages: [{ role: "user", content: "What is this?", images: [{ mediaType: "image/png", base64: "iVBORw0K" }] }],
    });
    expect(p2.slot).toBe("vision");
    expect(p2.messages[0]!.images).toEqual([{ mediaType: "image/png", base64: "iVBORw0K" }]);

    const p3 = parseSampleRequest({ prompt: "Think hard", modelTier: "complex" });
    expect(p3.slot).toBe("think");
  });

  test("rejects malformed inputs", () => {
    expectInvalid(null, "JSON object");
    expectInvalid({}, "either prompt or messages");
    expectInvalid({ prompt: "a", messages: [{ role: "user", content: "b" }] }, "not both");
    expectInvalid({ prompt: "   " }, "non-empty string");
    expectInvalid({ prompt: "a", extra: 1 }, "unknown sample field");
    expectInvalid({ messages: [] }, "non-empty array");
    expectInvalid({ messages: [{ role: "system", content: "x" }] }, '"user" or "assistant"');
    expectInvalid({ messages: [{ role: "assistant", content: "x", images: [] }] }, "only allowed on user");
    expectInvalid({ messages: [{ role: "user", content: "", images: [{ mediaType: "image/svg+xml", base64: "AAAA" }] }] }, "mediaType");
    expectInvalid({ messages: [{ role: "user", content: "", images: [{ mediaType: "image/png", base64: "not-b64!" }] }] }, "base64");
    expectInvalid({ prompt: "a", modelTier: "turbo" }, "modelTier");
    expectInvalid({ prompt: "a", maxTokens: 0 }, "maxTokens");
    expectInvalid({ prompt: "a", maxTokens: 1.5 }, "maxTokens");
    expectInvalid({ prompt: "a", temperature: 2.5 }, "temperature");
    expectInvalid({ prompt: "a", stream: "yes" }, "stream");
  });
});

describe("permissions consent store and sample HTTP routes", () => {
  let dir: string;
  let cfg: ReturnType<typeof loadConfig>;
  let srv: RunningServer;
  let app: string;
  let content: string;
  let agentToken: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "folio-sample-"));
    cfg = loadConfig({
      FOLIO_AUTH: "gateway",
      FOLIO_GATEWAY_KEY: "k",
      FOLIO_TOKEN_SECRET: "s".repeat(32),
      FOLIO_MODEL_SECRET: "m".repeat(32),
      FOLIO_DATA: dir,
      FOLIO_APP_PORT: "0",
      FOLIO_CONTENT_PORT: "0",
    });
    srv = startQuietServer(cfg);
    app = `http://127.0.0.1:${srv.app.port}`;
    content = `http://127.0.0.1:${srv.content.port}`;
    agentToken = createAgentToken(srv.db, "bot", "bob");
  });

  afterEach(async () => {
    srv.stop();
    await rm(dir, { recursive: true, force: true });
  });

  const makeArtifact = (caps: Record<string, unknown> | null = { sample: {} }) =>
    createArtifact(srv.db, cfg, {
      owner: "bob",
      author: "bob",
      title: "Sample Page",
      page: new TextEncoder().encode("<!doctype html><title>Sample</title><p>ok</p>"),
      files: [],
      capabilities: caps,
    }).then((r) => r.id);

  function wireProvider(url: string, key: string | undefined = "sk-secret-value-9999") {
    const provider = addInstanceProvider(srv.db, cfg, { name: "local-llm", baseUrl: url, api: "openai-chat", key });
    setDefaultChoice(srv.db, "default", { providerId: provider.id, model: "main-model", level: null });
    setDefaultChoice(srv.db, "smol", { providerId: provider.id, model: "fast-model", level: null });
    setDefaultChoice(srv.db, "think", { providerId: provider.id, model: "think-model", level: null });
    setDefaultChoice(srv.db, "vision", { providerId: provider.id, model: "vision-model", level: null });
    return provider;
  }

  test("content port sends restrictive Permissions-Policy header", async () => {
    const res = await fetch(`${content}/no-such-route`);
    const policy = res.headers.get("permissions-policy") ?? "";
    expect(policy).toContain("camera=()");
    expect(policy).toContain("microphone=()");
    expect(policy).toContain("geolocation=()");
    expect(policy).toContain("display-capture=()");
  });

  test("serveList and permissions reflect consent state, exclude agents and exports", async () => {
    const id = await makeArtifact({ sample: {}, db: {} });
    expect(serveList(srv.db, bobViewer, id, 1)).toContain("sample");
    expect(serveList(srv.db, bobViewer, id, 1, { exported: true })).not.toContain("sample");
    expect(serveList(srv.db, { kind: "agent", name: "bot", actsFor: "bob" }, id, 1)).not.toContain("sample");

    // Starts in "prompt" state for bob; db is "granted".
    const state1 = await dispatch(srv.db, cfg, bobViewer, id, 1, { cap: "permissions", method: "state", args: ["sample"] }, { readOnly: false });
    expect(state1).toBe("prompt");
    const exportState = await dispatch(srv.db, cfg, bobViewer, id, 1, { cap: "permissions", method: "state", args: ["sample"] }, { readOnly: true });
    expect(exportState).toBe("unavailable");
    expect(initFor(srv.db, bobViewer, id, 1, { exported: true }).serve).not.toContain("sample");

    // Persist granted -> denied -> reset to prompt.
    setConsent(srv.db, "bob", id, "sample", "granted");
    expect(getConsent(srv.db, "bob", id, "sample")).toBe("granted");
    expect(await dispatch(srv.db, cfg, bobViewer, id, 1, { cap: "permissions", method: "state", args: ["sample"] }, { readOnly: false })).toBe("granted");

    setConsent(srv.db, "bob", id, "sample", "denied");
    expect(getConsent(srv.db, "bob", id, "sample")).toBe("denied");
    setConsent(srv.db, "bob", id, "sample", "prompt");
    expect(getConsent(srv.db, "bob", id, "sample")).toBe("prompt");

    // List permissions includes model detail (unconfigured before provider added).
    const listed = listConsentPermissions(srv.db, bobViewer, id, serveList(srv.db, bobViewer, id, 1));
    expect(listed).toEqual([
      { capability: "sample", state: "prompt", detail: { provider: null, model: null, remote: null, anyRemote: false, configured: false } },
    ]);
  });

  test("permissions HTTP routes manage per-viewer consent and refuse agents", async () => {
    const id = await makeArtifact({ sample: {} });
    const mock = startMockProvider();
    try {
      wireProvider(mock.url);
      const agentRes = await fetch(`${app}/api/artifacts/${id}/permissions`, { headers: { Authorization: `Bearer ${agentToken}` } });
      expect(agentRes.status).toBe(403);

      const get1 = await fetch(`${app}/api/artifacts/${id}/permissions?v=1`, { headers: BOB });
      expect(get1.status).toBe(200);
      expect(await get1.json()).toEqual({
        permissions: [
          {
            capability: "sample",
            state: "prompt",
            detail: { provider: "local-llm", model: "main-model", remote: false, anyRemote: false, configured: true },
          },
        ],
      });

      // Adding a remote provider on the think role sets anyRemote: true even though default is local.
      const remoteProv = addInstanceProvider(srv.db, cfg, {
        name: "cloud-llm",
        baseUrl: "https://api.example.com/v1",
        api: "openai-chat",
        key: "sk-remote",
      });
      setDefaultChoice(srv.db, "think", { providerId: remoteProv.id, model: "big-think", level: null });
      const getRemote = await fetch(`${app}/api/artifacts/${id}/permissions?v=1`, { headers: BOB });
      expect(((await getRemote.json()) as any).permissions[0].detail).toEqual({
        provider: "local-llm",
        model: "main-model",
        remote: false,
        anyRemote: true,
        configured: true,
      });

      const putGrant = await fetch(`${app}/api/artifacts/${id}/permissions/sample`, {
        method: "PUT",
        headers: { ...BOB, "Content-Type": "application/json" },
        body: JSON.stringify({ state: "granted" }),
      });
      expect(putGrant.status).toBe(200);
      expect(await putGrant.json()).toEqual({ capability: "sample", state: "granted" });

      // Alice's consent is independent of Bob's.
      setGrants(srv.db, id, [{ principal: "user:alice", level: "view" }], () => true);
      const aliceGet = await fetch(`${app}/api/artifacts/${id}/permissions?v=1`, { headers: ALICE });
      expect(((await aliceGet.json()) as any).permissions[0].state).toBe("prompt");

      // Invalid capability or state refused cleanly.
      expect((await fetch(`${app}/api/artifacts/${id}/permissions/unknown`, {
        method: "PUT", headers: { ...BOB, "Content-Type": "application/json" }, body: JSON.stringify({ state: "granted" }),
      })).status).toBe(404);
      expect((await fetch(`${app}/api/artifacts/${id}/permissions/sample`, {
        method: "PUT", headers: { ...BOB, "Content-Type": "application/json" }, body: JSON.stringify({ state: "maybe" }),
      })).status).toBe(400);
    } finally {
      mock.stop();
    }
  });

  test("POST /sample enforces consent, routes tiers/vision, forwards maxTokens/temperature, and streams SSE", async () => {
    const id = await makeArtifact({ sample: {} });
    const mock = startMockProvider({ reply: "pong!", chunks: ["one ", "two ", "three"] });
    try {
      wireProvider(mock.url);

      // Malformed request fails invalid_argument BEFORE prompting for consent.
      const rBad = await fetch(`${app}/api/artifacts/${id}/sample?v=1`, {
        method: "POST",
        headers: { ...BOB, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "   " }),
      });
      expect(rBad.status).toBe(400);
      expect(((await rBad.json()) as any).error.code).toBe("invalid_argument");

      // Agent token and cross-site requests are refused on POST /sample.
      const rAgent = await fetch(`${app}/api/artifacts/${id}/sample?v=1`, {
        method: "POST",
        headers: { Authorization: `Bearer ${agentToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "ping" }),
      });
      expect(rAgent.status).toBe(403);
      const rCross = await fetch(`${app}/api/artifacts/${id}/sample?v=1`, {
        method: "POST",
        headers: { ...BOB, "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" },
        body: JSON.stringify({ prompt: "ping" }),
      });
      expect(rCross.status).toBe(403);

      // Prompt state -> 403 consent_required.
      const r1 = await fetch(`${app}/api/artifacts/${id}/sample?v=1`, {
        method: "POST",
        headers: { ...BOB, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "ping" }),
      });
      expect(r1.status).toBe(403);
      expect(((await r1.json()) as any).error.code).toBe("consent_required");

      // Denied state -> 403 not_granted.
      setConsent(srv.db, "bob", id, "sample", "denied");
      const r2 = await fetch(`${app}/api/artifacts/${id}/sample?v=1`, {
        method: "POST",
        headers: { ...BOB, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "ping" }),
      });
      expect(r2.status).toBe(403);
      expect(((await r2.json()) as any).error.code).toBe("not_granted");

      // Granted -> non-streaming completion works and forwards options.
      setConsent(srv.db, "bob", id, "sample", "granted");
      const r3 = await fetch(`${app}/api/artifacts/${id}/sample?v=1`, {
        method: "POST",
        headers: { ...BOB, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "ping", system: "short", modelTier: "quick", maxTokens: 64, temperature: 0.2 }),
      });
      expect(r3.status).toBe(200);
      expect(await r3.json()).toEqual({ text: "pong!", finishReason: "stop", model: "fast-model" });
      expect(mock.calls[0]!.body).toMatchObject({
        model: "fast-model",
        max_tokens: 64,
        temperature: 0.2,
        stream: false,
      });

      // Vision routing when images are present and tier omitted (image-only omits empty text part).
      const rVision = await fetch(`${app}/api/artifacts/${id}/sample?v=1`, {
        method: "POST",
        headers: { ...BOB, "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: [{ role: "user", content: "", images: [{ mediaType: "image/png", base64: "iVBORw0K" }] }],
        }),
      });
      expect(rVision.status).toBe(200);
      expect(((await rVision.json()) as any).model).toBe("vision-model");
      expect(mock.calls[1]!.body.messages[0].content).toEqual([
        { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0K" } },
      ]);

      // Streaming SSE emits delta events and final done event.
      const rStream = await fetch(`${app}/api/artifacts/${id}/sample?v=1`, {
        method: "POST",
        headers: { ...BOB, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "count", stream: true }),
      });
      expect(rStream.status).toBe(200);
      expect(rStream.headers.get("content-type")).toContain("text/event-stream");
      const rawSse = await rStream.text();
      const events = rawSse
        .trim()
        .split("\n\n")
        .map((block) => {
          const ev = /^event:\s*(.+)$/m.exec(block)?.[1];
          const data = /^data:\s*(.+)$/m.exec(block)?.[1];
          return { ev, data: data ? JSON.parse(data) : null };
        });
      expect(events.filter((e) => e.ev === "delta").map((e) => e.data)).toEqual([
        { delta: "one ", text: "one " },
        { delta: "two ", text: "one two " },
        { delta: "three", text: "one two three" },
      ]);
      expect(events.at(-1)).toEqual({ ev: "done", data: { text: "one two three", finishReason: "stop", model: "main-model" } });
    } finally {
      mock.stop();
    }
  });

  test("redacts provider keys/URLs on error, enforces concurrency limit, and aborts live on consent revocation", async () => {
    const id = await makeArtifact({ sample: {} });
    setConsent(srv.db, "bob", id, "sample", "granted");

    // 1. Key redaction on upstream error.
    const failing = startMockProvider({ failStatus: 500, failBody: "bad key sk-secret-value-9999 at upstream" });
    try {
      const p = wireProvider(failing.url, "sk-secret-value-9999");
      const res = await fetch(`${app}/api/artifacts/${id}/sample?v=1`, {
        method: "POST",
        headers: { ...BOB, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "hi" }),
      });
      expect(res.status).toBe(502);
      const err = ((await res.json()) as any).error;
      expect(err.code).toBe("upstream_error");
      expect(err.message).not.toContain("sk-secret-value-9999");
      expect(err.message).not.toContain(failing.url);
      // Clean provider choice for next subtest.
      setChoice(srv.db, "bob", "default", null);
      srv.db.query("DELETE FROM model_providers WHERE id = ?").run(p.id);
    } finally {
      failing.stop();
    }

    // 2. Concurrency limit + live abort when consent is revoked mid-stream.
    const slow = startMockProvider({ chunks: ["a", "b", "c", "d", "e"], delayMs: 80 });
    const prevLimit = SAMPLE_LIMITS.maxConcurrentPerPerson;
    SAMPLE_LIMITS.maxConcurrentPerPerson = 1;
    try {
      wireProvider(slow.url);
      const firstPromise = fetch(`${app}/api/artifacts/${id}/sample?v=1`, {
        method: "POST",
        headers: { ...BOB, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "slow", stream: true }),
      });
      await Bun.sleep(40);
      // Second concurrent call hits 429 rate_limited.
      const second = await fetch(`${app}/api/artifacts/${id}/sample?v=1`, {
        method: "POST",
        headers: { ...BOB, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "second" }),
      });
      expect(second.status).toBe(429);
      expect(((await second.json()) as any).error.code).toBe("rate_limited");

      // Revoking consent aborts the active stream with event: error not_granted.
      setConsent(srv.db, "bob", id, "sample", "denied");
      const firstRes = await firstPromise;
      const body = await firstRes.text();
      expect(body).toContain("event: error");
      expect(body).toContain('"code":"not_granted"');
    } finally {
      SAMPLE_LIMITS.maxConcurrentPerPerson = prevLimit;
      slow.stop();
    }

    // 3. Republishing without sample revokes sample on older versions too.
    setConsent(srv.db, "bob", id, "sample", "granted");
    await publishVersion(srv.db, cfg, id, {
      author: "bob",
      baseVersion: 1,
      page: new TextEncoder().encode("<!doctype html><title>No sample</title>"),
      files: [],
      capabilities: {},
    });
    const afterDrop = await fetch(`${app}/api/artifacts/${id}/sample?v=1`, {
      method: "POST",
      headers: { ...BOB, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "hi" }),
    });
    expect(afterDrop.status).toBe(400);
    expect(((await afterDrop.json()) as any).error.code).toBe("unavailable");
  });

  test("builtin auth: removing a user from the granting group aborts an in-flight sample stream with revoked", async () => {
    const br = await start({ FOLIO_AUTH: "builtin", FOLIO_MODEL_SECRET: "m".repeat(32) });
    const slow = startMockProvider({ chunks: ["a", "b", "c", "d", "e"], delayMs: 80 });
    try {
      createAccount(br.srv.db, { name: "owner", displayName: "Owner", role: "admin" });
      createAccount(br.srv.db, { name: "alice", displayName: "Alice", role: "member" });
      updateAccount(br.srv.db, "alice", { groups: ["team"] });
      await setPassword(br.srv.db, "alice", "correct horse battery");
      const signIn = await fetch(`${br.app}/api/signin`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: br.app },
        body: JSON.stringify({ name: "alice", password: "correct horse battery" }),
      });
      expect(signIn.status).toBe(204);
      const cookie = (signIn.headers.get("set-cookie") ?? "").split(";")[0]!;

      const provider = addInstanceProvider(br.srv.db, br.cfg, { name: "local-llm", baseUrl: slow.url, api: "openai-chat" });
      setDefaultChoice(br.srv.db, "default", { providerId: provider.id, model: "main-model", level: null });
      const { id } = await createArtifact(br.srv.db, br.cfg, {
        owner: "owner",
        author: "owner",
        title: "Group Page",
        page: new TextEncoder().encode("<!doctype html><title>Group</title>"),
        files: [],
        capabilities: { sample: {} },
      });
      setGrants(br.srv.db, id, [{ principal: "group:team", level: "view" }], () => true);
      setConsent(br.srv.db, "alice", id, "sample", "granted");

      const streamPromise = fetch(`${br.app}/api/artifacts/${id}/sample?v=1`, {
        method: "POST",
        headers: { Cookie: cookie, Origin: br.app, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "slow", stream: true }),
      });
      await Bun.sleep(40);
      updateAccount(br.srv.db, "alice", { groups: [] });
      const res = await streamPromise;
      const body = await res.text();
      expect(body).toContain("event: error");
      expect(body).toContain('"code":"revoked"');
    } finally {
      await stop(br);
      slow.stop();
    }
  });
});
