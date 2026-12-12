// Unit & API tests for device sensor capabilities (`camera`, `location`, `screen`, `motion`):
// capability parsing, serveList scoping (current+viewed, no exports, no agents), consent store,
// permissions HTTP routes, and SSE consent revocation.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { serveList } from "../src/bridge/dispatch";
import { CapabilityError, parseCapabilities } from "../src/domain/capabilities";
import { getConsent, setConsent } from "../src/domain/permissions";
import type { RunningServer } from "../src/server";
import { startQuietServer } from "./support/servers";

const SENSORS = ["camera", "location", "screen", "motion"] as const;

describe("device sensor capabilities and consent", () => {
  let dir: string;
  let srv: RunningServer;
  const bob = { "Folio-Gateway-Key": "k", "Remote-User": "bob", "Remote-Groups": "admins" };
  const baseUrl = () => `http://127.0.0.1:${srv.app.port}`;

  async function publishPage(caps: unknown): Promise<string> {
    const form = new FormData();
    form.set("page", "<!doctype html><title>Sensors</title><p>ok</p>");
    form.set("capabilities", JSON.stringify(caps));
    const res = await fetch(`${baseUrl()}/api/artifacts`, { method: "POST", headers: bob, body: form });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "folio-sensors-"));
    srv = startQuietServer(loadConfig({
      FOLIO_AUTH: "gateway",
      FOLIO_GATEWAY_KEY: "k",
      FOLIO_ADMINS: "bob",
      FOLIO_TOKEN_SECRET: "s".repeat(32),
      FOLIO_DATA: dir,
      FOLIO_APP_PORT: "0",
      FOLIO_CONTENT_PORT: "0",
    }));
  });

  afterEach(async () => {
    srv.stop();
    await rm(dir, { recursive: true, force: true });
  });

  test("parseCapabilities accepts true and {} for each sensor and refuses options", () => {
    expect(parseCapabilities({ camera: true, location: {}, screen: true, motion: {} })).toEqual({
      camera: true,
      location: {},
      screen: true,
      motion: {},
    });
    for (const cap of SENSORS) {
      expect(() => parseCapabilities({ [cap]: { extra: 1 } })).toThrow(CapabilityError);
      expect(() => parseCapabilities({ [cap]: false })).toThrow(CapabilityError);
    }
  });

  test("serveList enforces current+viewed declarations and excludes exports and agent tokens", async () => {
    const id = await publishPage({ camera: true, location: {}, screen: {}, motion: true });
    const person = { kind: "user" as const, name: "bob", groups: ["admins"] };
    const agent = { kind: "agent" as const, name: "bot", actsFor: "bob" };

    const served = serveList(srv.db, person, id, 1);
    for (const cap of SENSORS) expect(served).toContain(cap);

    const exported = serveList(srv.db, person, id, 1, { exported: true });
    for (const cap of SENSORS) expect(exported).not.toContain(cap);

    const agentServed = serveList(srv.db, agent, id, 1);
    for (const cap of SENSORS) expect(agentServed).not.toContain(cap);

    // Republish dropping camera & screen; v=1 loses only those two.
    const repub = new FormData();
    repub.set("base_version", "1");
    repub.set("capabilities", JSON.stringify({ location: {}, motion: {} }));
    expect((await fetch(`${baseUrl()}/api/artifacts/${id}/versions`, { method: "POST", headers: bob, body: repub })).status).toBe(200);

    const after = serveList(srv.db, person, id, 1);
    expect(after).not.toContain("camera");
    expect(after).not.toContain("screen");
    expect(after).toContain("location");
    expect(after).toContain("motion");
  });

  test("permissions routes store consent per sensor and stream SSE consent events", async () => {
    const id = await publishPage({ camera: {}, location: {}, screen: {}, motion: {} });

    const initial = (await (await fetch(`${baseUrl()}/api/artifacts/${id}/permissions?v=1`, { headers: bob })).json()) as {
      permissions: { capability: string; state: string }[];
    };
    expect(initial.permissions).toEqual([
      { capability: "camera", state: "prompt" },
      { capability: "location", state: "prompt" },
      { capability: "screen", state: "prompt" },
      { capability: "motion", state: "prompt" },
    ]);

    const ac = new AbortController();
    const streamRes = await fetch(`${baseUrl()}/api/artifacts/${id}/events?v=1`, { headers: bob, signal: ac.signal });
    const reader = streamRes.body!.getReader();
    const dec = new TextDecoder();
    await reader.read(); // ": open"

    for (const cap of SENSORS) {
      const put = await fetch(`${baseUrl()}/api/artifacts/${id}/permissions/${cap}`, {
        method: "PUT",
        headers: { ...bob, "Content-Type": "application/json" },
        body: JSON.stringify({ state: "granted" }),
      });
      expect(put.status).toBe(200);
      expect(getConsent(srv.db, "bob", id, cap)).toBe("granted");
      const chunk = dec.decode((await reader.read()).value);
      expect(chunk).toContain("event: consent");
      expect(chunk).toContain(`"capability":"${cap}"`);
      expect(chunk).toContain('"state":"granted"');
    }

    setConsent(srv.db, "bob", id, "camera", "denied");
    const deniedChunk = dec.decode((await reader.read()).value);
    expect(deniedChunk).toContain('"capability":"camera"');
    expect(deniedChunk).toContain('"state":"denied"');
    ac.abort();
  });
});
