// Unit + HTTP integration tests for Phase 4 Part 2: `tts` settings, 4-voice mapping,
// per-(viewer, artifact) consent, OpenAI /audio/speech synthesis, redaction, caps, and live revocation.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatch, initFor, serveList } from "../src/bridge/dispatch";
import { loadConfig } from "../src/config";
import { setGrants } from "../src/domain/access";
import { createAccount, setPassword, updateAccount } from "../src/domain/accounts";
import { createArtifact, publishVersion } from "../src/domain/artifacts";
import type { Viewer } from "../src/domain/identity";
import { addInstanceProvider, removeProvider } from "../src/domain/models/providers";
import { setConsent } from "../src/domain/permissions";
import { createAgentToken } from "../src/domain/tokens";
import { TTS_LIMITS, TtsError, parseTtsRequest, setDefaultTtsChoice } from "../src/domain/tts";
import type { RunningServer } from "../src/server";
import { start, startQuietServer, stop } from "./support/servers";

const BOB: Record<string, string> = { "Folio-Gateway-Key": "k", "Remote-User": "bob", "Remote-Groups": "admins" };
const ALICE: Record<string, string> = { "Folio-Gateway-Key": "k", "Remote-User": "alice" };
const bobViewer: Viewer = { kind: "user", name: "bob", groups: ["admins"] };

const FAKE_MP3 = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);

function startMockSpeech(opts: {
  audio?: Uint8Array;
  contentType?: string;
  delayMs?: number;
  failStatus?: number;
  failBody?: string;
} = {}) {
  const calls: { body: any; auth: string | null }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "kokoro" }, { id: "tts-1" }] });
      if (url.pathname !== "/v1/audio/speech") return new Response("not found", { status: 404 });
      const body = await req.json();
      calls.push({ body, auth: req.headers.get("authorization") });
      if (opts.delayMs) {
        const startAt = Date.now();
        while (Date.now() - startAt < opts.delayMs) {
          if (req.signal.aborted) return new Response(null, { status: 499 });
          await Bun.sleep(15);
        }
      }
      if (opts.failStatus) return new Response(opts.failBody ?? "speech failed", { status: opts.failStatus });
      return new Response(new Uint8Array(opts.audio ?? FAKE_MP3), {
        status: 200,
        headers: { "Content-Type": opts.contentType ?? "audio/mpeg" },
      });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/v1`, calls, stop: () => server.stop(true) };
}

describe("parseTtsRequest validation", () => {
  const expectInvalid = (raw: unknown, fragment: string) => {
    try {
      parseTtsRequest(raw);
    } catch (err) {
      expect(err).toBeInstanceOf(TtsError);
      expect((err as TtsError).code).toBe("invalid_argument");
      expect((err as TtsError).message).toContain(fragment);
      return;
    }
    throw new Error(`expected invalid_argument (${fragment})`);
  };

  test("accepts defaults and valid options", () => {
    expect(parseTtsRequest({ text: "Hello" })).toEqual({ text: "Hello", voice: "warm", speed: 1, format: "mp3" });
    expect(parseTtsRequest({ text: "Hi", voice: "af_heart", speed: 1.5, format: "wav" })).toEqual({
      text: "Hi",
      voice: "af_heart",
      speed: 1.5,
      format: "wav",
    });
  });

  test("rejects bad inputs", () => {
    expectInvalid(null, "JSON object");
    expectInvalid({ text: "   " }, "non-empty string");
    expectInvalid({ text: "x".repeat(TTS_LIMITS.maxTextChars + 1) }, "exceeds");
    expectInvalid({ text: "hi", extra: 1 }, "unknown tts field");
    expectInvalid({ text: "hi", voice: "bad voice!" }, "voice");
    expectInvalid({ text: "hi", speed: 0.1 }, "speed");
    expectInvalid({ text: "hi", speed: 5 }, "speed");
    expectInvalid({ text: "hi", format: "midi" }, "format");
  });
});

describe("tts settings, permissions, and HTTP synthesis", () => {
  let dir: string;
  let cfg: ReturnType<typeof loadConfig>;
  let srv: RunningServer;
  let app: string;
  let agentToken: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "folio-tts-"));
    cfg = loadConfig({
      FOLIO_AUTH: "gateway",
      FOLIO_GATEWAY_KEY: "k",
      FOLIO_ADMINS: "bob",
      FOLIO_TOKEN_SECRET: "s".repeat(32),
      FOLIO_MODEL_SECRET: "m".repeat(32),
      FOLIO_DATA: dir,
      FOLIO_APP_PORT: "0",
      FOLIO_CONTENT_PORT: "0",
    });
    srv = startQuietServer(cfg);
    app = `http://127.0.0.1:${srv.app.port}`;
    agentToken = createAgentToken(srv.db, "bot", "bob");
  });

  afterEach(async () => {
    srv.stop();
    await rm(dir, { recursive: true, force: true });
  });

  const makeArtifact = (caps: Record<string, unknown> | null = { tts: {} }) =>
    createArtifact(srv.db, cfg, {
      owner: "bob",
      author: "bob",
      title: "TTS Page",
      page: new TextEncoder().encode("<!doctype html><title>TTS</title><p>ok</p>"),
      files: [],
      capabilities: caps,
    }).then((r) => r.id);

  test("settings routes manage admin default, personal override, test, Anthropic refusal, and cascade delete", async () => {
    const mock = startMockSpeech();
    try {
      const prov = addInstanceProvider(srv.db, cfg, { name: "kokoro-local", baseUrl: mock.url, api: "openai-chat", key: "sk-tts-secret-4321" });
      const anth = addInstanceProvider(srv.db, cfg, { name: "anth", baseUrl: "https://api.anthropic.com", api: "anthropic", key: "sk-ant" });

      // Anthropic provider rejected for TTS.
      const badAnth = await fetch(`${app}/api/models/tts/default`, {
        method: "PUT",
        headers: { ...BOB, "Content-Type": "application/json" },
        body: JSON.stringify({ providerId: anth.id, model: "claude-3" }),
      });
      expect(badAnth.status).toBe(400);

      // Non-admin cannot set admin default.
      const nonAdmin = await fetch(`${app}/api/models/tts/default`, {
        method: "PUT",
        headers: { ...ALICE, "Content-Type": "application/json" },
        body: JSON.stringify({ providerId: prov.id, model: "kokoro" }),
      });
      expect(nonAdmin.status).toBe(403);

      // Admin sets default with custom Kokoro voice map.
      const setDef = await fetch(`${app}/api/models/tts/default`, {
        method: "PUT",
        headers: { ...BOB, "Content-Type": "application/json" },
        body: JSON.stringify({ providerId: prov.id, model: "kokoro", voices: { warm: "af_heart", deep: "am_adam" } }),
      });
      expect(setDef.status).toBe(200);
      const defJson = (await setDef.json()) as any;
      expect(defJson.tts.resolved).toEqual({
        choice: { providerId: prov.id, model: "kokoro", voices: { warm: "af_heart", clear: "alloy", bright: "shimmer", deep: "am_adam" } },
        from: "admin",
        provider: { id: prov.id, name: "kokoro-local", remote: false },
      });

      // Alice inherits admin default and can run /api/models/tts/test.
      const testRes = await fetch(`${app}/api/models/tts/test`, { method: "POST", headers: ALICE });
      expect(testRes.status).toBe(200);
      expect(await testRes.json()).toEqual({ bytes: FAKE_MP3.length, contentType: "audio/mpeg", voice: "af_heart", model: "kokoro" });

      // Alice sets personal override, then clears it.
      const setOwn = await fetch(`${app}/api/models/tts`, {
        method: "PUT",
        headers: { ...ALICE, "Content-Type": "application/json" },
        body: JSON.stringify({ providerId: prov.id, model: "tts-1", voices: { warm: "echo" } }),
      });
      expect(setOwn.status).toBe(200);
      expect(((await setOwn.json()) as any).tts.resolved.from).toBe("you");

      const clearOwn = await fetch(`${app}/api/models/tts`, { method: "DELETE", headers: ALICE });
      expect(clearOwn.status).toBe(200);
      expect(((await clearOwn.json()) as any).tts.resolved.from).toBe("admin");

      // Deleting provider cascades tts_settings cleanly.
      removeProvider(srv.db, prov.id);
      const afterDel = (await (await fetch(`${app}/api/models`, { headers: BOB })).json()) as any;
      expect(afterDel.tts.resolved).toBeNull();
    } finally {
      mock.stop();
    }
  });

  test("POST /tts enforces consent, exclusions, voice mapping, redaction, size cap, and concurrency", async () => {
    const id = await makeArtifact({ tts: {} });
    expect(serveList(srv.db, bobViewer, id, 1)).toContain("tts");
    expect(serveList(srv.db, bobViewer, id, 1, { exported: true })).not.toContain("tts");
    expect(serveList(srv.db, { kind: "agent", name: "bot", actsFor: "bob" }, id, 1)).not.toContain("tts");
    expect(initFor(srv.db, bobViewer, id, 1, { exported: true }).serve).not.toContain("tts");
    expect(await dispatch(srv.db, cfg, bobViewer, id, 1, { cap: "permissions", method: "state", args: ["tts"] }, { readOnly: false })).toBe("prompt");

    const mock = startMockSpeech({ contentType: "audio/wav" });
    try {
      const prov = addInstanceProvider(srv.db, cfg, { name: "local-tts", baseUrl: mock.url, api: "openai-chat", key: "sk-tts-secret-4321" });
      setDefaultTtsChoice(srv.db, { providerId: prov.id, model: "kokoro", voices: { bright: "af_sky" } });

      // Permissions list surfaces local TTS metadata.
      const permRes = await fetch(`${app}/api/artifacts/${id}/permissions?v=1`, { headers: BOB });
      expect(await permRes.json()).toEqual({
        permissions: [{ capability: "tts", state: "prompt", detail: { provider: "local-tts", model: "kokoro", remote: false, configured: true } }],
      });

      // Agent rejected 403.
      expect((await fetch(`${app}/api/artifacts/${id}/tts?v=1`, {
        method: "POST", headers: { Authorization: `Bearer ${agentToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ text: "hi" }),
      })).status).toBe(403);

      // Invalid payload fails 400 BEFORE consent_required.
      const bad = await fetch(`${app}/api/artifacts/${id}/tts?v=1`, {
        method: "POST", headers: { ...BOB, "Content-Type": "application/json" }, body: JSON.stringify({ text: "   " }),
      });
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as any).error.code).toBe("invalid_argument");

      // Prompt -> 403 consent_required; denied -> 403 not_granted.
      const promptRes = await fetch(`${app}/api/artifacts/${id}/tts?v=1`, {
        method: "POST", headers: { ...BOB, "Content-Type": "application/json" }, body: JSON.stringify({ text: "hi" }),
      });
      expect(promptRes.status).toBe(403);
      expect(((await promptRes.json()) as any).error.code).toBe("consent_required");

      setConsent(srv.db, "bob", id, "tts", "denied");
      const deniedRes = await fetch(`${app}/api/artifacts/${id}/tts?v=1`, {
        method: "POST", headers: { ...BOB, "Content-Type": "application/json" }, body: JSON.stringify({ text: "hi" }),
      });
      expect(deniedRes.status).toBe(403);
      expect(((await deniedRes.json()) as any).error.code).toBe("not_granted");

      // Granted -> synthesizes audio with mapped voice.
      setConsent(srv.db, "bob", id, "tts", "granted");
      const ok = await fetch(`${app}/api/artifacts/${id}/tts?v=1`, {
        method: "POST",
        headers: { ...BOB, "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Hello TraceFolio", voice: "bright", speed: 1.25, format: "wav" }),
      });
      expect(ok.status).toBe(200);
      expect(ok.headers.get("content-type")).toBe("audio/wav");
      expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
      expect(ok.headers.get("x-folio-voice")).toBe("af_sky");
      expect(new Uint8Array(await ok.arrayBuffer())).toEqual(FAKE_MP3);
      expect(mock.calls[0]!.body).toEqual({
        model: "kokoro",
        input: "Hello TraceFolio",
        voice: "af_sky",
        response_format: "wav",
        speed: 1.25,
      });

      // Republish without tts -> unavailable even on v1.
      await publishVersion(srv.db, cfg, id, {
        author: "bob",
        baseVersion: 1,
        page: new TextEncoder().encode("<!doctype html><title>No TTS</title>"),
        files: [],
        capabilities: {},
      });
      const dropped = await fetch(`${app}/api/artifacts/${id}/tts?v=1`, {
        method: "POST", headers: { ...BOB, "Content-Type": "application/json" }, body: JSON.stringify({ text: "hi" }),
      });
      expect(dropped.status).toBe(400);
      expect(((await dropped.json()) as any).error.code).toBe("unavailable");
    } finally {
      mock.stop();
    }
  });

  test("redacts upstream key/URL, enforces audio byte cap, and aborts live on builtin group removal", async () => {
    const id = await makeArtifact({ tts: {} });
    setConsent(srv.db, "bob", id, "tts", "granted");

    // 1. Key + URL redaction.
    const failing = startMockSpeech({ failStatus: 500, failBody: "auth sk-tts-secret-4321 failed" });
    try {
      const prov = addInstanceProvider(srv.db, cfg, { name: "bad-tts", baseUrl: failing.url, api: "openai-chat", key: "sk-tts-secret-4321" });
      setDefaultTtsChoice(srv.db, { providerId: prov.id, model: "kokoro" });
      const res = await fetch(`${app}/api/artifacts/${id}/tts?v=1`, {
        method: "POST", headers: { ...BOB, "Content-Type": "application/json" }, body: JSON.stringify({ text: "hi" }),
      });
      expect(res.status).toBe(502);
      const err = ((await res.json()) as any).error;
      expect(err.code).toBe("upstream_error");
      expect(err.message).not.toContain("sk-tts-secret-4321");
      expect(err.message).not.toContain(failing.url);
      removeProvider(srv.db, prov.id);
    } finally {
      failing.stop();
    }

    // 2. Oversized audio rejected cleanly.
    const big = startMockSpeech({ audio: new Uint8Array(2048) });
    const prevBytes = TTS_LIMITS.maxAudioBytes;
    TTS_LIMITS.maxAudioBytes = 512;
    try {
      const prov = addInstanceProvider(srv.db, cfg, { name: "big-tts", baseUrl: big.url, api: "openai-chat" });
      setDefaultTtsChoice(srv.db, { providerId: prov.id, model: "kokoro" });
      const res = await fetch(`${app}/api/artifacts/${id}/tts?v=1`, {
        method: "POST", headers: { ...BOB, "Content-Type": "application/json" }, body: JSON.stringify({ text: "hi" }),
      });
      expect(res.status).toBe(502);
      expect(((await res.json()) as any).error.code).toBe("upstream_error");
      removeProvider(srv.db, prov.id);
    } finally {
      TTS_LIMITS.maxAudioBytes = prevBytes;
      big.stop();
    }

    // 3. Concurrency cap (429 rate_limited) and clean slot release.
    const slowCap = startMockSpeech({ delayMs: 120 });
    const prevConc = TTS_LIMITS.maxConcurrentPerPerson;
    TTS_LIMITS.maxConcurrentPerPerson = 1;
    try {
      const prov = addInstanceProvider(srv.db, cfg, { name: "conc-tts", baseUrl: slowCap.url, api: "openai-chat" });
      setDefaultTtsChoice(srv.db, { providerId: prov.id, model: "kokoro" });
      const first = fetch(`${app}/api/artifacts/${id}/tts?v=1`, {
        method: "POST", headers: { ...BOB, "Content-Type": "application/json" }, body: JSON.stringify({ text: "first" }),
      });
      await Bun.sleep(30);
      const second = await fetch(`${app}/api/artifacts/${id}/tts?v=1`, {
        method: "POST", headers: { ...BOB, "Content-Type": "application/json" }, body: JSON.stringify({ text: "second" }),
      });
      expect(second.status).toBe(429);
      expect(((await second.json()) as any).error.code).toBe("rate_limited");
      expect((await first).status).toBe(200);
      // Slot released cleanly after first completes.
      const third = await fetch(`${app}/api/artifacts/${id}/tts?v=1`, {
        method: "POST", headers: { ...BOB, "Content-Type": "application/json" }, body: JSON.stringify({ text: "third" }),
      });
      expect(third.status).toBe(200);
      removeProvider(srv.db, prov.id);
    } finally {
      TTS_LIMITS.maxConcurrentPerPerson = prevConc;
      slowCap.stop();
    }

    // 4. Builtin auth: removing user from granting group aborts in-flight TTS with revoked.
    const br = await start({ FOLIO_AUTH: "builtin", FOLIO_MODEL_SECRET: "m".repeat(32) });
    const slow = startMockSpeech({ delayMs: 300 });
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
      const cookie = (signIn.headers.get("set-cookie") ?? "").split(";")[0]!;
      const prov = addInstanceProvider(br.srv.db, br.cfg, { name: "slow-tts", baseUrl: slow.url, api: "openai-chat" });
      setDefaultTtsChoice(br.srv.db, { providerId: prov.id, model: "kokoro" });
      const { id: gid } = await createArtifact(br.srv.db, br.cfg, {
        owner: "owner",
        author: "owner",
        title: "Group TTS",
        page: new TextEncoder().encode("<!doctype html><title>Group TTS</title>"),
        files: [],
        capabilities: { tts: {} },
      });
      setGrants(br.srv.db, gid, [{ principal: "group:team", level: "view" }], () => true);
      setConsent(br.srv.db, "alice", gid, "tts", "granted");

      const reqPromise = fetch(`${br.app}/api/artifacts/${gid}/tts?v=1`, {
        method: "POST",
        headers: { Cookie: cookie, Origin: br.app, "Content-Type": "application/json" },
        body: JSON.stringify({ text: "slow" }),
      });
      await Bun.sleep(40);
      updateAccount(br.srv.db, "alice", { groups: [] });
      const res = await reqPromise;
      expect(res.status).toBe(404);
      expect(((await res.json()) as any).error.code).toBe("revoked");
    } finally {
      await stop(br);
      slow.stop();
    }
  });
});
