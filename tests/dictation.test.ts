// Unit & API tests for `dictation` speech-to-text configuration, Settings endpoints, consent enforcement,
// bounded multipart upload parsing, upstream proxying, error redaction, concurrency cap, and live revocation.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { serveList } from "../src/bridge/dispatch";
import {
  DICTATION_LIMITS,
  DictationError,
  dictationTargetInfo,
  parseDictationInput,
  resolveDictationOrNull,
  runDictation,
  setDefaultDictationChoice,
  setDictationChoice,
} from "../src/domain/dictation";
import {
  addInstanceProvider,
  addPersonalKey,
  removeProvider,
  updateInstanceProvider,
} from "../src/domain/models/providers";
import { setChoice, setDefaultChoice } from "../src/domain/models/roles";
import { getConsent, setConsent } from "../src/domain/permissions";
import { createAgentToken } from "../src/domain/tokens";
import type { RunningServer } from "../src/server";
import { startQuietServer } from "./support/servers";

// Valid tiny 16 kHz mono 16-bit PCM WAV (~160 bytes) for test uploads.
function makeTinyWav(): Uint8Array<ArrayBuffer> {
  const samples = 60;
  const dataBytes = samples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const put = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  put(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  put(8, "WAVE");
  put(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  put(36, "data");
  view.setUint32(40, dataBytes, true);
  return new Uint8Array(buf);
}

const TINY_WAV = makeTinyWav();

describe("parseDictationInput", () => {
  test("accepts standard audio MIME types, normalizes video/webm, and trims language/prompt", () => {
    const webm = parseDictationInput({
      audio: TINY_WAV,
      contentType: "video/webm;codecs=opus",
      language: " en-US ",
      prompt: "  TraceFolio glossary  ",
    });
    expect(webm.mime).toBe("audio/webm");
    expect(webm.filename).toBe("dictation.webm");
    expect(webm.language).toBe("en-US");
    expect(webm.prompt).toBe("TraceFolio glossary");

    const mp4 = parseDictationInput({ audio: TINY_WAV, contentType: "video/mp4" });
    expect(mp4.mime).toBe("audio/mp4");
    expect(mp4.filename).toBe("dictation.mp4");

    const mp3 = parseDictationInput({ audio: TINY_WAV, contentType: "audio/mpeg" });
    expect(mp3.mime).toBe("audio/mpeg");
    expect(mp3.filename).toBe("dictation.mp3");
    expect(mp3.language).toBe("");
    expect(mp3.prompt).toBe("");
  });

  test("rejects empty audio, unsupported MIME, bad language tags, and overly long prompts", () => {
    const bad = (input: Parameters<typeof parseDictationInput>[0]) => {
      try {
        parseDictationInput(input);
      } catch (err) {
        expect(err).toBeInstanceOf(DictationError);
        expect((err as DictationError).code).toBe("invalid_argument");
        return;
      }
      throw new Error("expected invalid_argument");
    };
    bad({ audio: new Uint8Array(0), contentType: "audio/wav" });
    bad({ audio: TINY_WAV, contentType: "application/pdf" });
    bad({ audio: TINY_WAV, contentType: "" });
    bad({ audio: TINY_WAV, contentType: "audio/wav", language: "english please!" });
    bad({ audio: TINY_WAV, contentType: "audio/wav", language: "x" });
    bad({ audio: TINY_WAV, contentType: "audio/wav", prompt: "a".repeat(DICTATION_LIMITS.maxPromptChars + 1) });
  });
});

describe("dictation settings and API", () => {
  let dir: string;
  let cfg: ReturnType<typeof loadConfig>;
  let srv: RunningServer;
  let mockStt: ReturnType<typeof Bun.serve>;
  let lastForm: { model: string | null; language: string | null; prompt: string | null; filename: string | null; size: number; auth: string | null } | null = null;
  let mockHandler: (req: Request) => Response | Promise<Response>;

  const bob = { "Folio-Gateway-Key": "k", "Remote-User": "bob", "Remote-Groups": "admins" };
  const eve = { "Folio-Gateway-Key": "k", "Remote-User": "eve" };
  const baseUrl = () => `http://127.0.0.1:${srv.app.port}`;

  async function publishPage(caps: unknown, headers: Record<string, string> = bob): Promise<string> {
    const form = new FormData();
    form.set("page", "<!doctype html><title>Dictation</title><p>hi</p>");
    form.set("capabilities", JSON.stringify(caps));
    const res = await fetch(`${baseUrl()}/api/artifacts`, { method: "POST", headers, body: form });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  function audioForm(bytes: Uint8Array = TINY_WAV, extra: Record<string, string> = {}): FormData {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(bytes)], { type: "audio/wav" }), "clip.wav");
    form.append("content_type", extra.content_type ?? "audio/wav");
    if (extra.language !== undefined) form.append("language", extra.language);
    if (extra.prompt !== undefined) form.append("prompt", extra.prompt);
    return form;
  }

  beforeEach(async () => {
    lastForm = null;
    mockHandler = async (req) => {
      const form = await req.formData();
      const file = form.get("file");
      lastForm = {
        model: typeof form.get("model") === "string" ? (form.get("model") as string) : null,
        language: typeof form.get("language") === "string" ? (form.get("language") as string) : null,
        prompt: typeof form.get("prompt") === "string" ? (form.get("prompt") as string) : null,
        filename: file instanceof File ? file.name : null,
        size: file instanceof Blob ? file.size : 0,
        auth: req.headers.get("authorization"),
      };
      return Response.json({ text: "  hello world  ", language: "en", duration: 1.25 });
    };
    mockStt = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => mockHandler(req),
    });

    dir = await mkdtemp(join(tmpdir(), "folio-dictation-"));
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
  });

  afterEach(async () => {
    srv.stop();
    mockStt.stop(true);
    await rm(dir, { recursive: true, force: true });
  });

  test("settings CRUD, admin default fallback, Anthropic refusal on save & read, cascade delete, never falls back to chat roles", async () => {
    const sttProv = addInstanceProvider(srv.db, cfg, {
      name: "whisper-local",
      baseUrl: `http://127.0.0.1:${mockStt.port}/v1`,
      api: "openai-chat",
      key: "sk-secret-whisper-key",
    });
    const anthProv = addInstanceProvider(srv.db, cfg, {
      name: "anth-box",
      baseUrl: `http://127.0.0.1:${mockStt.port}/v1`,
      api: "anthropic",
    });
    const personal = addPersonalKey(srv.db, cfg, "eve", "openai", "sk-eve-personal-key");

    // Chat roles alone do NOT configure dictation.
    setDefaultChoice(srv.db, "default", { providerId: sttProv.id, model: "llama-chat", level: null });
    setChoice(srv.db, "bob", "default", { providerId: sttProv.id, model: "llama-chat", level: null });
    expect(resolveDictationOrNull(srv.db, "bob")).toBeNull();
    expect(dictationTargetInfo(srv.db, "bob")).toEqual({ provider: null, model: null, remote: null, configured: false });

    // Non-admin cannot set default (403).
    const nonAdminDef = await fetch(`${baseUrl()}/api/models/dictation/default`, {
      method: "PUT",
      headers: { ...eve, "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: sttProv.id, model: "whisper-1" }),
    });
    expect(nonAdminDef.status).toBe(403);

    // Admin default rejects personal key (403) and Anthropic (400).
    const personalAsDef = await fetch(`${baseUrl()}/api/models/dictation/default`, {
      method: "PUT",
      headers: { ...bob, "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: personal.id, model: "whisper-1" }),
    });
    expect(personalAsDef.status).toBe(403);

    const anthSave = await fetch(`${baseUrl()}/api/models/dictation`, {
      method: "PUT",
      headers: { ...bob, "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: anthProv.id, model: "whisper-1" }),
    });
    expect(anthSave.status).toBe(400);

    // Admin sets default; eve inherits it; /api/models filters out Anthropic from dictation.providers.
    const setDef = await fetch(`${baseUrl()}/api/models/dictation/default`, {
      method: "PUT",
      headers: { ...bob, "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: sttProv.id, model: "faster-whisper-v3", language: "en" }),
    });
    expect(setDef.status).toBe(200);

    const eveModels = (await (await fetch(`${baseUrl()}/api/models`, { headers: eve })).json()) as {
      dictation: {
        providers: { id: string }[];
        own: unknown;
        resolved: { choice: { model: string; language: string }; from: string; provider: { name: string; remote: boolean } };
      };
    };
    expect(eveModels.dictation.providers.some((p) => p.id === anthProv.id)).toBe(false);
    expect(eveModels.dictation.providers.some((p) => p.id === sttProv.id)).toBe(true);
    expect(eveModels.dictation.own).toBeNull();
    expect(eveModels.dictation.resolved.choice.model).toBe("faster-whisper-v3");
    expect(eveModels.dictation.resolved.choice.language).toBe("en");
    expect(eveModels.dictation.resolved.from).toBe("admin");

    // Test endpoint hits /audio/transcriptions with silent WAV and returns model + durationMs.
    const tested = await fetch(`${baseUrl()}/api/models/dictation/test`, { method: "POST", headers: bob });
    expect(tested.status).toBe(200);
    const testedJson = (await tested.json()) as { model: string; text: string; durationMs: number };
    expect(testedJson.model).toBe("faster-whisper-v3");
    expect(testedJson.text).toBe("hello world");
    expect(testedJson.durationMs).toBeGreaterThanOrEqual(0);
    expect(lastForm?.auth).toBe("Bearer sk-secret-whisper-key");
    expect(lastForm?.language).toBe("en");
    expect(lastForm?.size).toBeGreaterThan(1000);

    // Invalid language tag on PUT /api/models/dictation fails 400.
    const badLang = await fetch(`${baseUrl()}/api/models/dictation`, {
      method: "PUT",
      headers: { ...bob, "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: sttProv.id, model: "whisper-1", language: "not valid!" }),
    });
    expect(badLang.status).toBe(400);

    // Clearing personal choice via PUT { providerId: null } works.
    const setOwn = await fetch(`${baseUrl()}/api/models/dictation`, {
      method: "PUT",
      headers: { ...eve, "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: personal.id, model: "whisper-1" }),
    });
    expect(setOwn.status).toBe(200);
    expect(resolveDictationOrNull(srv.db, "eve")?.from).toBe("you");

    const clearOwn = await fetch(`${baseUrl()}/api/models/dictation`, {
      method: "PUT",
      headers: { ...eve, "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: null }),
    });
    expect(clearOwn.status).toBe(200);
    expect(resolveDictationOrNull(srv.db, "eve")?.from).toBe("admin");

    // Editing the provider to Anthropic later immediately stops it resolving on read.
    updateInstanceProvider(srv.db, cfg, sttProv.id, { api: "anthropic" });
    expect(resolveDictationOrNull(srv.db, "eve")).toBeNull();
    updateInstanceProvider(srv.db, cfg, sttProv.id, { api: "openai-chat" });
    expect(resolveDictationOrNull(srv.db, "eve")?.choice.model).toBe("faster-whisper-v3");

    // Deleting provider cascades dictation_settings.
    removeProvider(srv.db, sttProv.id);
    expect(resolveDictationOrNull(srv.db, "eve")).toBeNull();
  });

  test("POST /api/artifacts/:id/dictation enforces consent, declarations, agent refusal, size caps, and proxies multipart", async () => {
    const prov = addInstanceProvider(srv.db, cfg, {
      name: "whisper-local",
      baseUrl: `http://127.0.0.1:${mockStt.port}/v1`,
      api: "openai-chat",
      key: "sk-super-secret-token",
    });
    setDefaultDictationChoice(srv.db, { providerId: prov.id, model: "whisper-large", language: "en" });

    const id = await publishPage({ dictation: {} });
    const plainId = await publishPage({});
    const token = createAgentToken(srv.db, "bot", "bob");

    // Excluded from exported copies and agent tokens.
    expect(serveList(srv.db, { kind: "user", name: "bob", groups: [] }, id, 1)).toContain("dictation");
    expect(serveList(srv.db, { kind: "user", name: "bob", groups: [] }, id, 1, { exported: true })).not.toContain("dictation");
    expect(serveList(srv.db, { kind: "agent", name: "bot", actsFor: "bob" }, id, 1)).not.toContain("dictation");

    // Agent token rejected with 403.
    const agentRes = await fetch(`${baseUrl()}/api/artifacts/${id}/dictation?v=1`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: audioForm(),
    });
    expect(agentRes.status).toBe(403);

    // Undeclared artifact rejected with 400 unavailable.
    const undeclaredRes = await fetch(`${baseUrl()}/api/artifacts/${plainId}/dictation?v=1`, {
      method: "POST",
      headers: bob,
      body: audioForm(),
    });
    expect(undeclaredRes.status).toBe(400);
    expect(((await undeclaredRes.json()) as { error: { code: string } }).error.code).toBe("unavailable");

    // Prompt state: bad fields fail invalid_argument before prompting, valid call returns 403 consent_required.
    const badFieldForm = audioForm();
    badFieldForm.append("bogus", "1");
    const badFieldRes = await fetch(`${baseUrl()}/api/artifacts/${id}/dictation?v=1`, {
      method: "POST",
      headers: bob,
      body: badFieldForm,
    });
    expect(badFieldRes.status).toBe(400);
    expect(((await badFieldRes.json()) as { error: { code: string } }).error.code).toBe("invalid_argument");

    const promptRes = await fetch(`${baseUrl()}/api/artifacts/${id}/dictation?v=1`, {
      method: "POST",
      headers: bob,
      body: audioForm(),
    });
    expect(promptRes.status).toBe(403);
    expect(((await promptRes.json()) as { error: { code: string } }).error.code).toBe("consent_required");

    // Permissions endpoint exposes dictation target detail.
    const perms = (await (await fetch(`${baseUrl()}/api/artifacts/${id}/permissions?v=1`, { headers: bob })).json()) as {
      permissions: { capability: string; state: string; detail: { provider: string; model: string; remote: boolean; configured: boolean } }[];
    };
    const dictPerm = perms.permissions.find((p) => p.capability === "dictation");
    expect(dictPerm).toEqual({
      capability: "dictation",
      state: "prompt",
      detail: { provider: "whisper-local", model: "whisper-large", remote: false, configured: true },
    });

    // Grant consent and transcribe.
    setConsent(srv.db, "bob", id, "dictation", "granted");
    const okRes = await fetch(`${baseUrl()}/api/artifacts/${id}/dictation?v=1`, {
      method: "POST",
      headers: bob,
      body: audioForm(TINY_WAV, { language: "es", prompt: "Buenos dias" }),
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("cache-control")).toBe("no-store");
    expect(await okRes.json()).toEqual({ text: "hello world", language: "en", durationSeconds: 1.25 });
    expect(lastForm).toEqual({
      model: "whisper-large",
      language: "es",
      prompt: "Buenos dias",
      filename: "dictation.wav",
      size: TINY_WAV.byteLength,
      auth: "Bearer sk-super-secret-token",
    });

    // text/plain upstream response works cleanly too.
    mockHandler = () => new Response("  plain text transcript\n", { headers: { "Content-Type": "text/plain; charset=utf-8" } });
    const plainTextRes = await fetch(`${baseUrl()}/api/artifacts/${id}/dictation?v=1`, {
      method: "POST",
      headers: bob,
      body: audioForm(),
    });
    expect(plainTextRes.status).toBe(200);
    expect(await plainTextRes.json()).toEqual({ text: "plain text transcript" });

    // Upstream errors redact API keys and base URLs.
    mockHandler = () => new Response(`bad key sk-super-secret-token at http://127.0.0.1:${mockStt.port}/v1`, { status: 500 });
    const errRes = await fetch(`${baseUrl()}/api/artifacts/${id}/dictation?v=1`, {
      method: "POST",
      headers: bob,
      body: audioForm(),
    });
    expect(errRes.status).toBe(502);
    const errJson = (await errRes.json()) as { error: { code: string; message: string } };
    expect(errJson.error.code).toBe("upstream_error");
    expect(errJson.error.message).not.toContain("sk-super-secret-token");
    expect(errJson.error.message).not.toContain(`127.0.0.1:${mockStt.port}`);

    // Denied consent returns 403 not_granted.
    setConsent(srv.db, "bob", id, "dictation", "denied");
    expect(getConsent(srv.db, "bob", id, "dictation")).toBe("denied");
    const deniedRes = await fetch(`${baseUrl()}/api/artifacts/${id}/dictation?v=1`, {
      method: "POST",
      headers: bob,
      body: audioForm(),
    });
    expect(deniedRes.status).toBe(403);
    expect(((await deniedRes.json()) as { error: { code: string } }).error.code).toBe("not_granted");

    // Republishing without dictation blocks old v=1 as well.
    setConsent(srv.db, "bob", id, "dictation", "granted");
    const repub = new FormData();
    repub.set("base_version", "1");
    repub.set("capabilities", JSON.stringify({}));
    expect((await fetch(`${baseUrl()}/api/artifacts/${id}/versions`, { method: "POST", headers: bob, body: repub })).status).toBe(200);
    const droppedRes = await fetch(`${baseUrl()}/api/artifacts/${id}/dictation?v=1`, {
      method: "POST",
      headers: bob,
      body: audioForm(),
    });
    expect(droppedRes.status).toBe(400);
    expect(((await droppedRes.json()) as { error: { code: string } }).error.code).toBe("unavailable");

    // Oversized upload is rejected with 413 too_large by the streaming byte cap.
    const repub2 = new FormData();
    repub2.set("base_version", "2");
    repub2.set("capabilities", JSON.stringify({ dictation: {} }));
    expect((await fetch(`${baseUrl()}/api/artifacts/${id}/versions`, { method: "POST", headers: bob, body: repub2 })).status).toBe(200);
    const chunk = new Uint8Array(1024 * 1024);
    let sentChunks = 0;
    const hugeStream = new ReadableStream({
      pull(controller) {
        if (sentChunks++ < 27) controller.enqueue(chunk);
        else controller.close();
      },
    });
    const huge = await fetch(`${baseUrl()}/api/artifacts/${id}/dictation?v=3`, {
      method: "POST",
      headers: {
        ...bob,
        "Content-Type": "multipart/form-data; boundary=----huge",
      },
      body: hugeStream,
    });
    expect(huge.status).toBe(413);
    expect(((await huge.json()) as { error: { code: string } }).error.code).toBe("too_large");
  });

  test("enforces concurrency cap, releases slots cleanly, and aborts live on consent revoke", async () => {
    const prov = addInstanceProvider(srv.db, cfg, {
      name: "whisper-local",
      baseUrl: `http://127.0.0.1:${mockStt.port}/v1`,
      api: "openai-chat",
    });
    setDictationChoice(srv.db, "bob", { providerId: prov.id, model: "whisper-1" });
    const id = await publishPage({ dictation: {} });
    setConsent(srv.db, "bob", id, "dictation", "granted");

    let releasePending!: () => void;
    let entered = 0;
    const gate = new Promise<void>((r) => {
      releasePending = r;
    });
    const fakeFetch: typeof fetch = (async (_url, init) => {
      entered++;
      const signal = init?.signal;
      await Promise.race([
        gate,
        new Promise<void>((_, reject) => {
          signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        }),
      ]);
      return Response.json({ text: "ok" });
    }) as typeof fetch;

    const viewer = { kind: "user" as const, name: "bob", groups: ["admins"] };
    const p1 = runDictation(srv.db, cfg, viewer, id, 1, { audio: TINY_WAV, contentType: "audio/wav" }, { fetchImpl: fakeFetch }).catch((e) => e);
    const p2 = runDictation(srv.db, cfg, viewer, id, 1, { audio: TINY_WAV, contentType: "audio/wav" }, { fetchImpl: fakeFetch }).catch((e) => e);
    while (entered < 2) await Bun.sleep(5);

    // 3rd concurrent request hits rate_limited (429).
    await expect(
      runDictation(srv.db, cfg, viewer, id, 1, { audio: TINY_WAV, contentType: "audio/wav" }, { fetchImpl: fakeFetch }),
    ).rejects.toMatchObject({ code: "rate_limited", status: 429 });

    // Revoking consent mid-flight aborts both in-flight requests with not_granted and releases slots.
    setConsent(srv.db, "bob", id, "dictation", "denied");
    expect(await p1).toMatchObject({ code: "not_granted" });
    expect(await p2).toMatchObject({ code: "not_granted" });

    // After re-granting, slots were released cleanly.
    releasePending();
    setConsent(srv.db, "bob", id, "dictation", "granted");
    const after = await runDictation(srv.db, cfg, viewer, id, 1, { audio: TINY_WAV, contentType: "audio/wav" }, { fetchImpl: fakeFetch });
    expect(after).toEqual({ text: "ok" });
  });

  test("event stream emits consent updates only to the matching viewer", async () => {
    const id = await publishPage({ dictation: {} });
    // Grant eve view access too.
    const grantRes = await fetch(`${baseUrl()}/api/artifacts/${id}/grants`, {
      method: "PUT",
      headers: { ...bob, "Content-Type": "application/json" },
      body: JSON.stringify({ grants: [{ principal: "user:eve", level: "view" }] }),
    });
    expect(grantRes.status).toBe(200);

    const ac = new AbortController();
    const bobStream = await fetch(`${baseUrl()}/api/artifacts/${id}/events?v=1`, { headers: bob, signal: ac.signal });
    const eveStream = await fetch(`${baseUrl()}/api/artifacts/${id}/events?v=1`, { headers: eve, signal: ac.signal });
    const bobReader = bobStream.body!.getReader();
    const eveReader = eveStream.body!.getReader();
    const dec = new TextDecoder();

    // Read initial ": open" frames.
    await bobReader.read();
    await eveReader.read();

    // Change bob's dictation consent: bob receives event: consent, eve does not.
    setConsent(srv.db, "bob", id, "dictation", "denied");
    const bobChunk = dec.decode((await bobReader.read()).value);
    expect(bobChunk).toContain("event: consent");
    expect(bobChunk).toContain('"capability":"dictation"');
    expect(bobChunk).toContain('"state":"denied"');

    const eveGot = await Promise.race([
      eveReader.read().then((r) => dec.decode(r.value)),
      Bun.sleep(80).then(() => "quiet"),
    ]);
    expect(eveGot).toBe("quiet");
    ac.abort();
  });
});
