// The server half of the page bridge, without a browser: what a version serves, the built-in
// permissions capability, and the two runtime routes the viewer shell relays to.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CallError } from "../src/bridge/errors";
import { dispatch, serveList } from "../src/bridge/dispatch";
import { loadConfig, type Config } from "../src/config";
import type { Viewer } from "../src/domain/identity";
import { createAgentToken } from "../src/domain/tokens";
import type { RunningServer } from "../src/server";
import { startQuietServer } from "./support/servers";

let dir: string;
let cfg: Config;
let srv: RunningServer;
let base: string;

const gateway = (user: string): Record<string, string> => ({ "Folio-Gateway-Key": "gw-key", "Remote-User": user });
const bob = gateway("bob");
const alice = gateway("alice");
const bobViewer: Viewer = { kind: "user", name: "bob", groups: [] };

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-bridge-"));
  cfg = loadConfig({
    FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "gw-key", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir,
    FOLIO_APP_PORT: "0", FOLIO_CONTENT_PORT: "0",
  });
  srv = startQuietServer(cfg);
  base = `http://127.0.0.1:${srv.app.port}`;
});

afterAll(async () => {
  await srv.stop();
  await rm(dir, { recursive: true, force: true });
});

async function publishWith(capabilities?: unknown): Promise<string> {
  const form = new FormData();
  form.set("page", "<title>Bridge</title><p>hi</p>");
  if (capabilities !== undefined) form.set("capabilities", JSON.stringify(capabilities));
  const res = await fetch(`${base}/api/artifacts`, { method: "POST", headers: bob, body: form });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

const post = (id: string, body: unknown, headers = bob) =>
  fetch(`${base}/api/artifacts/${id}/runtime`, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });

async function errorOf(res: Response, status: number): Promise<{ code: string; message: string }> {
  expect(res.status).toBe(status);
  return ((await res.json()) as { error: { code: string; message: string } }).error;
}

async function rejection(promise: Promise<unknown>): Promise<CallError> {
  try {
    await promise;
  } catch (e) {
    expect(e).toBeInstanceOf(CallError);
    return e as CallError;
  }
  throw new Error("the call did not reject");
}

describe("serveList", () => {
  test("permissions, user and artifact (by either name) are always served; the internal names never are", async () => {
    const id = await publishWith();
    expect(serveList(srv.db, bobViewer, id, 1)).toEqual(["permissions", "user", "artifact", "self"]);
    const all = await publishWith({ db: {}, downloads: true, assets: {} });
    const serve = serveList(srv.db, bobViewer, all, 1);
    expect(serve).toContain("permissions");
    expect(serve).toContain("db");
    expect(serve).not.toContain("runtime");
    expect(serve).not.toContain("storage");
  });

  test("a declared name is served only on the version that declares it", async () => {
    const id = await publishWith({ db: {} });
    expect(serveList(srv.db, bobViewer, id, 1)).toContain("db");
    const form = new FormData();
    form.set("page", "<p>v2</p>");
    form.set("base_version", "1");
    form.set("capabilities", "{}");
    expect((await fetch(`${base}/api/artifacts/${id}/versions`, { method: "POST", headers: bob, body: form })).status).toBe(200);
    expect(serveList(srv.db, bobViewer, id, 2)).toEqual(["permissions", "user", "artifact", "self"]);
    expect(serveList(srv.db, bobViewer, id, 1)).toContain("db");
  });
});

describe("permissions", () => {
  const run = (id: string, method: string, args: unknown[]) =>
    dispatch(srv.db, cfg, bobViewer, id, 1, { cap: "permissions", method, args }, { readOnly: false });

  test("permissions state", async () => {
    const id = await publishWith({ db: {} });
    expect(await run(id, "state", ["db"])).toBe("granted");
    expect(await run(id, "state", ["downloads"])).toBe("unavailable");
    expect(await run(id, "state", ["no-such-thing"])).toBe("unavailable");
    expect(await run(id, "state", ["db:scoped"])).toBe("unavailable");
    expect(await run(id, "state", [])).toEqual({ permissions: "granted", user: "granted", artifact: "granted", self: "granted", db: "granted" });
    expect((await rejection(run(id, "manage", []))).code).toBe("unavailable");
  });

  test("request answers the same states and never asks", async () => {
    const id = await publishWith({ db: {} });
    expect(await run(id, "request", [])).toEqual({ permissions: "granted", user: "granted", artifact: "granted", self: "granted", db: "granted" });
    expect(await run(id, "request", [["db", "downloads"]])).toEqual({ db: "granted", downloads: "unavailable" });
    expect(await run(id, "request", [[]])).toEqual({});
  });

  test("malformed arguments are invalid_argument", async () => {
    const id = await publishWith();
    for (const [method, args] of [["state", [5]], ["state", ["a", "b"]], ["request", ["db"]], ["request", [[1]]], ["manage", [1]], ["nope", []]] as const) {
      expect((await rejection(run(id, method, [...args]))).code).toBe("invalid_argument");
    }
  });

  test("a capability that is not served is unavailable", async () => {
    const id = await publishWith();
    const call = (cap: string) => dispatch(srv.db, cfg, bobViewer, id, 1, { cap, method: "get", args: [] }, { readOnly: false });
    // `storage` is routed without a declaration (the runtime's own write, tests/storage.test.ts), so it is not among them.
    for (const cap of ["db", "runtime", "nope", "__proto__"]) expect((await rejection(call(cap))).code).toBe("unavailable");
    // `runtime.init` is the export binding's own (answerExportCall); no dispatch caller, read-only or not, reaches it.
    const readOnly = await rejection(dispatch(srv.db, cfg, bobViewer, id, 1, { cap: "runtime", method: "init", args: [] }, { readOnly: true }));
    expect(readOnly.code).toBe("unavailable");
  });
});

describe("artifact", () => {
  const NONE = { id: "", title: "", type: null };
  const metadata = (id: string, refs: unknown[], viewer = bobViewer, cap = "artifact") =>
    dispatch(srv.db, cfg, viewer, id, 1, { cap, method: "metadata", args: [refs] }, { readOnly: false });

  test("init says whether the page may publish itself", async () => {
    const init = async (caps?: unknown) => {
      const id = await publishWith(caps);
      return ((await (await fetch(`${base}/api/artifacts/${id}/runtime?v=1`, { headers: bob })).json()) as { publish: boolean }).publish;
    };
    expect(await init()).toBe(false);
    expect(await init({ artifact: {} })).toBe(true);
    expect(await init({ self: {} })).toBe(true);
    expect(await init({ artifact: { publish: true } })).toBe(true);
    expect(await init({ artifact: { publish: false } })).toBe(false);
  });

  test("metadata answers only what the viewer can open, keyed by the input", async () => {
    const here = await publishWith();
    const mine = await publishWith();
    const trashed = await publishWith();
    expect((await fetch(`${base}/api/artifacts/${trashed}`, { method: "DELETE", headers: bob })).status).toBe(200);
    const form = new FormData();
    form.set("page", "<title>Private</title>");
    const theirs = ((await (await fetch(`${base}/api/artifacts`, { method: "POST", headers: alice, body: form })).json()) as { id: string }).id;
    const link = `https://elsewhere.example/a/${mine}`;
    const out = await metadata(here, [mine, link, theirs, trashed, "nope", "a".repeat(22), `ftp://x/a/${mine}`, `https://x/b/${mine}`]);
    const found = { id: mine, title: "Bridge", type: null };
    expect(out).toEqual({
      [mine]: found, [link]: found, [theirs]: NONE, [trashed]: NONE, nope: NONE, ["a".repeat(22)]: NONE,
      [`ftp://x/a/${mine}`]: NONE, [`https://x/b/${mine}`]: NONE,
    });
    // The legacy name answers the same.
    expect(await metadata(here, [mine], bobViewer, "self")).toEqual({ [mine]: found });
  });

  test("metadata answers at most 200 distinct artifacts", async () => {
    const here = await publishWith();
    const refs = [here, ...Array.from({ length: 200 }, (_, i) => String(i).padStart(22, "0")), `http://x/a/${here}`];
    const late = await publishWith();
    const out = (await metadata(here, [...refs, late])) as Record<string, { id: string }>;
    expect(out[here]!.id).toBe(here);
    expect(out[`http://x/a/${here}`]!.id).toBe(here); // the same artifact again is not another one
    expect(out[late]).toEqual(NONE);
  });

  test("metadata arguments are checked", async () => {
    const id = await publishWith();
    for (const args of [[], ["x"], [[1]], [[], []]]) {
      const err = await rejection(dispatch(srv.db, cfg, bobViewer, id, 1, { cap: "artifact", method: "metadata", args }, { readOnly: false }));
      expect(err.code).toBe("invalid_argument");
    }
    const publish = await rejection(dispatch(srv.db, cfg, bobViewer, id, 1, { cap: "artifact", method: "publish", args: ["<!doctype html>"] }, { readOnly: false }));
    expect(publish.code).toBe("invalid_argument");
    // An export's copy of the page may not publish at all.
    const exported = await rejection(dispatch(srv.db, cfg, bobViewer, id, 1, { cap: "artifact", method: "publish", args: ["<!doctype html>"] }, { readOnly: true }));
    expect(exported.code).toBe("not_granted");
  });
});

describe("runtime routes", () => {
  test("GET answers the init for the version asked", async () => {
    const id = await publishWith({ db: {} });
    const res = await fetch(`${base}/api/artifacts/${id}/runtime?v=1`, { headers: bob });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      artifactId: id, version: 1, serve: ["permissions", "user", "artifact", "self", "db"], publish: false,
    });
    expect((await errorOf(await fetch(`${base}/api/artifacts/${id}/runtime?v=9`, { headers: bob }), 404)).code).toBe("not_found");
    expect((await errorOf(await fetch(`${base}/api/artifacts/${id}/runtime`, { headers: bob }), 400)).code).toBe("bad_request");
  });

  test("runtime route needs view", async () => {
    const id = await publishWith({ db: {} });
    expect((await errorOf(await fetch(`${base}/api/artifacts/${id}/runtime?v=1`, { headers: alice }), 404)).code).toBe("not_found");
    expect((await errorOf(await post(id, { v: 1, cap: "permissions", method: "state", args: ["db"] }, alice), 404)).code).toBe("not_found");
    const grant = await fetch(`${base}/api/artifacts/${id}/grants`, {
      method: "PUT", headers: { ...bob, "Content-Type": "application/json" },
      body: JSON.stringify({ grants: [{ principal: "user:alice", level: "view" }] }),
    });
    expect(grant.status).toBe(200);
    const init = (await (await fetch(`${base}/api/artifacts/${id}/runtime?v=1`, { headers: alice })).json()) as { serve: string[] };
    expect(init.serve).toContain("db");
  });

  test("POST relays a call and answers {value}", async () => {
    const id = await publishWith({ db: {} });
    const res = await post(id, { v: 1, cap: "permissions", method: "state", args: ["db"] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ value: "granted" });
    // An agent acts as its user.
    const agent = { Authorization: `Bearer ${createAgentToken(srv.db, "bridge-bot", "bob")}` };
    expect(await (await post(id, { v: 1, cap: "permissions", method: "state", args: ["downloads"] }, agent)).json()).toEqual({ value: "unavailable" });
  });

  test("POST answers the capability's own error code", async () => {
    const id = await publishWith();
    expect((await errorOf(await post(id, { v: 1, cap: "permissions", method: "manage", args: [] }), 400)).code).toBe("unavailable");
    expect((await errorOf(await post(id, { v: 1, cap: "db", method: "get", args: [] }), 400)).code).toBe("unavailable");
    for (const body of [{ v: 1, cap: 1, method: "state", args: [] }, { v: 1, cap: "permissions", args: [] }, { v: 1, cap: "permissions", method: "state", args: "db" }]) {
      expect((await errorOf(await post(id, body), 400)).code).toBe("invalid_argument");
    }
    expect((await errorOf(await post(id, { cap: "permissions", method: "state", args: [] }), 400)).code).toBe("bad_request");
    expect((await errorOf(await post(id, { v: 7, cap: "permissions", method: "state", args: [] }), 404)).code).toBe("not_found");
  });

  test("POST from another site is refused", async () => {
    const id = await publishWith();
    const res = await fetch(`${base}/api/artifacts/${id}/runtime`, {
      method: "POST", headers: { ...bob, "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" },
      body: JSON.stringify({ v: 1, cap: "permissions", method: "state", args: [] }),
    });
    expect((await errorOf(res, 403)).code).toBe("cross_site");
  });
});
