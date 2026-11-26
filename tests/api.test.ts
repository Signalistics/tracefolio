import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { connect } from "node:net";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config";
import { createAgentToken } from "../src/domain/tokens";
import type { RunningServer } from "../src/server";
import { startQuietServer } from "./support/servers";

let dir: string;
let cfg: Config;
let srv: RunningServer;
let base: string;
let contentBase: string;
let agent: string; // Bearer token for an agent acting for bob

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-api-"));
  cfg = loadConfig({
    FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "gw-key", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir,
    FOLIO_APP_PORT: "0", FOLIO_CONTENT_PORT: "0",
  });
  srv = startQuietServer(cfg);
  base = `http://127.0.0.1:${srv.app.port}`;
  contentBase = `http://127.0.0.1:${srv.content.port}`;
  agent = createAgentToken(srv.db, "bot", "bob");
});
afterEach(async () => {
  srv.stop();
  await rm(dir, { recursive: true, force: true });
});

const gateway = (user: string, groups = ""): Record<string, string> => ({
  "Folio-Gateway-Key": "gw-key", "Remote-User": user, ...(groups ? { "Remote-Groups": groups } : {}),
});
const asAgent = (): Record<string, string> => ({ Authorization: `Bearer ${agent}` });
const bob = gateway("bob");
const alice = gateway("alice");

function upload(fields: Record<string, string | Blob>, files: Record<string, string | Blob> = {}): FormData {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  for (const [path, v] of Object.entries(files)) form.set(`file:${path}`, typeof v === "string" ? new File([v], "f") : v);
  return form;
}

const call = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) => fetch(base + path, init);
const send = (method: string, path: string, headers: Record<string, string>, body?: BodyInit) =>
  call(path, { method, headers, body });

async function publishAs(headers: Record<string, string>, page = "<title>Hello</title><p>hi</p>", files: Record<string, string | Blob> = {}) {
  const res = await send("POST", "/api/artifacts", headers, upload({ page }, files));
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; version: number; url: string };
}

async function errorOf(res: Response, status: number): Promise<{ code: string; message: string; [k: string]: unknown }> {
  expect(res.status).toBe(status);
  return ((await res.json()) as { error: { code: string; message: string } }).error;
}

describe("publish and read", () => {
  test("publish and fetch", async () => {
    const created = await publishAs(asAgent());
    expect(created.version).toBe(1);
    expect(created.url).toBe(`${cfg.publicAppOrigin}/a/${created.id}`);

    const res = await call(`/api/artifacts/${created.id}`, { headers: bob });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.artifact.title).toBe("Hello");
    expect(body.artifact.owner).toBe("bob");
    expect(body.artifact.currentVersion).toBe(1);
    expect(body.versions.map((v: any) => [v.n, v.author])).toEqual([[1, "agent:bot"]]);
    expect(body.level).toBe("owner");
    expect(body.grants).toEqual([]);
    expect(body.grantLevels).toEqual(["view", "comment", "interact", "admin"]);
    expect(body.pinned).toBe(false);
  });

  test("a version's manifest is read at view level; v picks the version; a bad or missing v is refused", async () => {
    const { id } = await publishAs(bob, "<p>one</p>", { "a.txt": "A" });
    await send("PUT", `/api/artifacts/${id}/grants`, { ...bob, "Content-Type": "application/json" },
      JSON.stringify({ grants: [{ principal: "user:alice", level: "view" }] }));
    const second = await send("POST", `/api/artifacts/${id}/versions`, bob,
      upload({ base_version: "1", remove: JSON.stringify(["a.txt"]) }, { "b.txt": "B" }));
    expect(second.status).toBe(200);

    const fetchShown = async (query: string) => (await call(`/api/artifacts/${id}${query}`, { headers: alice })).json() as Promise<any>;
    const current = await fetchShown("");
    expect(current.manifestVersion).toBe(2);
    expect(Object.keys(current.manifest).sort()).toEqual(["b.txt", "index.html"]);
    expect(current.manifest["b.txt"]).toEqual({ sha: expect.stringMatching(/^[0-9a-f]{64}$/), size: 1, type: "text/plain" });
    const first = await fetchShown("?v=1");
    expect(first.manifestVersion).toBe(1);
    expect(Object.keys(first.manifest).sort()).toEqual(["a.txt", "index.html"]);

    const missing = await errorOf(await call(`/api/artifacts/${id}?v=9`, { headers: alice }), 404);
    expect(missing.message).toBe("not found");
    for (const bad of ["0", "x", "1.5", "-1"]) await errorOf(await call(`/api/artifacts/${id}?v=${bad}`, { headers: alice }), 400);
    // Someone who may not know the artifact exists is told nothing about its versions either.
    await errorOf(await call(`/api/artifacts/${id}?v=1`, { headers: gateway("stranger") }), 404);
  });

  test("an artifact can be created with a type; a bad type is refused; a republish cannot change it", async () => {
    const res = await send("POST", "/api/artifacts", bob, upload({ page: "<p>d</p>", type: "docs" }));
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    expect((await (await call(`/api/artifacts/${id}`, { headers: bob })).json() as any).artifact.type).toBe("docs");
    expect(((await (await call("/api/artifacts", { headers: bob })).json()) as any).items[0].type).toBe("docs");
    for (const bad of ["Docs", "", "a b", "x".repeat(33), "a_b"]) {
      expect((await errorOf(await send("POST", "/api/artifacts", bob, upload({ page: "<p>d</p>", type: bad })), 400)).code).toBe("bad_request");
    }
    expect((await errorOf(await send("POST", `/api/artifacts/${id}/versions`, bob, upload({ base_version: "1", type: "design" })), 400)).code).toBe("bad_request");
    const plain = await publishAs(bob);
    expect((await (await call(`/api/artifacts/${plain.id}`, { headers: bob })).json() as any).artifact.type).toBeNull();
  });

  test("healthz needs no auth", async () => {
    const res = await call("/healthz");
    expect(await res.json()).toEqual({ ok: true });
  });

  test("a version's raw file downloads, with ranges, and never renders as the app", async () => {
    const { id } = await publishAs(bob, "<p>x</p>", { "data.json": '{"a":1}' });
    const res = await call(`/api/artifacts/${id}/files/data.json?v=1`, { headers: bob });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"a":1}');
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("content-disposition")).toBe("attachment");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");

    const part = await call(`/api/artifacts/${id}/files/data.json`, { headers: { ...bob, Range: "bytes=1-3" } });
    expect(part.status).toBe(206);
    expect(await part.text()).toBe('"a"');

    await errorOf(await call(`/api/artifacts/${id}/files/nope.txt`, { headers: bob }), 404);
    await errorOf(await call(`/api/artifacts/${id}/files/data.json?v=9`, { headers: bob }), 404);
    await errorOf(await call(`/api/artifacts/${id}/files/data.json`, { headers: alice }), 404);
  });
});

describe("authentication", () => {
  test("no auth is 401", async () => {
    const err = await errorOf(await call("/api/artifacts"), 401);
    expect(err.code).toBe("unauthorized");
    await errorOf(await send("POST", "/api/artifacts", {}, upload({ page: "x" })), 401);
  });

  test("a wrong gateway key or bad bearer token is 401", async () => {
    await errorOf(await call("/api/artifacts", { headers: { ...bob, "Folio-Gateway-Key": "nope" } }), 401);
    await errorOf(await call("/api/artifacts", { headers: { Authorization: "Bearer folio_wrong" } }), 401);
  });

  test("unknown routes and methods", async () => {
    await errorOf(await call("/nowhere"), 404);
    await errorOf(await call("/api/nowhere", { headers: bob }), 404);
    const res = await send("PATCH", "/api/artifacts", bob);
    expect((await errorOf(res, 405)).code).toBe("method_not_allowed");
    expect(res.headers.get("allow")).toBe("GET, POST");
  });
});

describe("access", () => {
  test("unshared is 404, the same as an absent id or a trashed one", async () => {
    const { id } = await publishAs(bob);
    const theirs = await call(`/api/artifacts/${id}`, { headers: alice });
    const random = await call("/api/artifacts/doesnotexist0000000000", { headers: alice });
    expect(theirs.status).toBe(404);
    expect(random.status).toBe(404);
    const body = await theirs.text();
    expect(body).toBe(await random.text());

    // Trashed, seen by its own owner: the same body again.
    await send("DELETE", `/api/artifacts/${id}`, bob);
    const trashed = await call(`/api/artifacts/${id}`, { headers: bob });
    expect(trashed.status).toBe(404);
    expect(await trashed.text()).toBe(body);

    // And every write route answers an outsider the same way.
    const { id: other } = await publishAs(bob);
    for (const [method, path] of [
      ["POST", `/api/artifacts/${other}/versions`], ["DELETE", `/api/artifacts/${other}`], ["PUT", `/api/artifacts/${other}/grants`],
      ["POST", `/api/artifacts/${other}/pin`], ["POST", `/api/artifacts/${other}/view-token`], ["POST", `/api/artifacts/${other}/restore`],
    ] as const) {
      const res = await send(method, path, alice);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe(body);
    }
  });

  test("share then visible; a viewer who cannot publish is told why", async () => {
    const { id } = await publishAs(bob);
    const put = await send("PUT", `/api/artifacts/${id}/grants`, { ...bob, "Content-Type": "application/json" },
      JSON.stringify({ grants: [{ principal: "user:alice", level: "view" }] }));
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ grants: [{ principal: "user:alice", level: "view" }] });

    const seen = await call(`/api/artifacts/${id}`, { headers: alice });
    expect(seen.status).toBe(200);
    const body = (await seen.json()) as any;
    expect(body.level).toBe("view");
    expect(body.grants).toBeUndefined(); // only the owner sees who else has access
    expect(body.grantLevels).toBeUndefined();

    const err = await errorOf(await send("POST", `/api/artifacts/${id}/versions`, alice, upload({ base_version: "1", page: "<p>v2</p>" })), 403);
    expect(err.code).toBe("not_writer");
    expect((await errorOf(await send("DELETE", `/api/artifacts/${id}`, alice), 403)).code).toBe("not_owner");
    expect((await errorOf(await send("PUT", `/api/artifacts/${id}/grants`, { ...alice, "Content-Type": "application/json" }, "{}"), 403)).code).toBe("not_owner");
  });

  test("an admin grant can republish; a bad grant is 400 and changes nothing", async () => {
    const { id } = await publishAs(bob);
    const json = { ...bob, "Content-Type": "application/json" };
    await send("PUT", `/api/artifacts/${id}/grants`, json, JSON.stringify({ grants: [{ principal: "group:team", level: "admin" }] }));
    const res = await send("POST", `/api/artifacts/${id}/versions`, gateway("alice", "team"), upload({ base_version: "1", page: "<p>v2</p>" }));
    expect(await res.json()).toEqual({ version: 2, url: `${cfg.publicAppOrigin}/a/${id}` });

    const bad = await send("PUT", `/api/artifacts/${id}/grants`, json, JSON.stringify({ grants: [{ principal: "nobody", level: "view" }] }));
    expect((await errorOf(bad, 400)).code).toBe("bad_grant");
    const after = (await (await call(`/api/artifacts/${id}`, { headers: bob })).json()) as any;
    expect(after.grants).toEqual([{ principal: "group:team", level: "admin" }]);

    expect((await errorOf(await send("PUT", `/api/artifacts/${id}/grants`, json, "not json"), 400)).code).toBe("bad_request");
    expect((await errorOf(await send("PUT", `/api/artifacts/${id}/grants`, json, "{}"), 400)).code).toBe("bad_request");
  });

  test("delete, restore: owner only, and an agent acts for its owner", async () => {
    const { id } = await publishAs(asAgent());
    // The agent owns nothing itself: the artifact belongs to bob.
    expect(((await (await call(`/api/artifacts/${id}`, { headers: bob })).json()) as any).artifact.owner).toBe("bob");

    const aliceGrant = { ...bob, "Content-Type": "application/json" };
    await send("PUT", `/api/artifacts/${id}/grants`, aliceGrant, JSON.stringify({ grants: [{ principal: "everyone", level: "view" }] }));
    expect((await errorOf(await send("POST", `/api/artifacts/${id}/restore`, alice), 403)).code).toBe("not_owner");

    expect((await send("DELETE", `/api/artifacts/${id}`, asAgent())).status).toBe(200);
    await errorOf(await call(`/api/artifacts/${id}`, { headers: bob }), 404);
    await errorOf(await send("POST", `/api/artifacts/${id}/restore`, alice), 404); // trashed: outsiders cannot learn it exists
    expect((await send("POST", `/api/artifacts/${id}/restore`, asAgent())).status).toBe(200);
    expect((await call(`/api/artifacts/${id}`, { headers: bob })).status).toBe(200);
    await errorOf(await send("POST", "/api/artifacts/nonexistent/restore", bob), 404);
  });
});

describe("publishing", () => {
  test("republish bumps the version and carries files over; remove drops them", async () => {
    const { id } = await publishAs(bob, "<p>1</p>", { "a.txt": "A", "b.txt": "B" });
    const res = await send("POST", `/api/artifacts/${id}/versions`, bob,
      upload({ base_version: "1", remove: JSON.stringify(["a.txt"]), label: "second" }, { "c.txt": "C" }));
    expect(await res.json()).toEqual({ version: 2, url: `${cfg.publicAppOrigin}/a/${id}` });
    const body = (await (await call(`/api/artifacts/${id}`, { headers: bob })).json()) as any;
    expect(body.versions.map((v: any) => [v.n, v.label])).toEqual([[2, "second"], [1, null]]);
    expect((await call(`/api/artifacts/${id}/files/a.txt`, { headers: bob })).status).toBe(404);
    expect(await (await call(`/api/artifacts/${id}/files/b.txt`, { headers: bob })).text()).toBe("B");
    expect(await (await call(`/api/artifacts/${id}/files/c.txt`, { headers: bob })).text()).toBe("C");
  });

  test("conflict over http", async () => {
    const { id } = await publishAs(bob, "<p>1</p>", { "a.txt": "A" });
    await send("POST", `/api/artifacts/${id}/versions`, bob, upload({ base_version: "1", page: "<p>2</p>" }));
    const err = await errorOf(await send("POST", `/api/artifacts/${id}/versions`, bob, upload({ base_version: "1", page: "<p>3</p>" })), 409);
    expect(err.code).toBe("conflict");
    expect(err.live).toBe(2);
    expect(Object.keys(err.manifest as object).sort()).toEqual(["a.txt", "index.html"]);
  });

  test("bad path is 400", async () => {
    const res = await send("POST", "/api/artifacts", bob, upload({ page: "<p>x</p>" }, { "../escape.txt": "x" }));
    expect((await errorOf(res, 400)).code).toBe("bad_path");
  });

  test("the page is sent as `page`, not as a file", async () => {
    const res = await send("POST", "/api/artifacts", bob, upload({ page: "<p>x</p>" }, { "index.html": "x" }));
    expect((await errorOf(res, 400)).code).toBe("bad_path");
  });

  test("cdn refusal is 400 and names the url", async () => {
    const res = await send("POST", "/api/artifacts", bob, upload({ page: '<script src="https://unpkg.com/react"></script>' }));
    const err = await errorOf(res, 400);
    expect(err.code).toBe("unversioned");
    expect(err.url).toBe("https://unpkg.com/react");
  });

  test("limits are 400 with the limit's code", async () => {
    const small = loadConfig({
      FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "gw-key", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir,
      FOLIO_APP_PORT: "0", FOLIO_CONTENT_PORT: "0", FOLIO_LIMIT_PAGE_BYTES: "10",
    });
    srv.stop();
    srv = startQuietServer(small);
    base = `http://127.0.0.1:${srv.app.port}`;
    const res = await send("POST", "/api/artifacts", bob, upload({ page: "<p>way more than ten bytes</p>" }));
    expect((await errorOf(res, 400)).code).toBe("page_too_large");
  });

  test("capabilities that are not an object are 400 bad_capabilities", async () => {
    const res = await send("POST", "/api/artifacts", bob, upload({ page: "x", capabilities: "[1]" }));
    expect((await errorOf(res, 400)).code).toBe("bad_capabilities");
  });

  test("a malformed upload is 400 bad_request", async () => {
    const cases: [string, FormData | string][] = [
      ["no page", upload({ title: "t" })],
      ["capabilities not JSON", upload({ page: "x", capabilities: "{nope" })],
      ["unknown field", upload({ page: "x", colour: "red" })],
      ["a file where text belongs", upload({ page: "x", title: new File(["t"], "t") })],
      ["base_version on create", upload({ page: "x", base_version: "1" })],
      ["not multipart", "page=x"],
    ];
    for (const [label, body] of cases) {
      const res = await send("POST", "/api/artifacts", bob, body);
      expect([label, (await errorOf(res, 400)).code]).toEqual([label, "bad_request"]);
    }

    const { id } = await publishAs(bob);
    const republish: [string, FormData][] = [
      ["no base_version", upload({ page: "x" })],
      ["base_version 0", upload({ base_version: "0" })],
      ["base_version not a number", upload({ base_version: "one" })],
      ["base_version fractional", upload({ base_version: "1.5" })],
      ["remove not an array", upload({ base_version: "1", remove: '"a"' })],
      ["remove not strings", upload({ base_version: "1", remove: "[1]" })],
      ["page sent twice", (() => { const f = upload({ base_version: "1", page: "a" }); f.append("page", "b"); return f; })()],
    ];
    for (const [label, body] of republish) {
      const res = await send("POST", `/api/artifacts/${id}/versions`, bob, body);
      expect([label, (await errorOf(res, 400)).code]).toEqual([label, "bad_request"]);
    }
  });

  test("if_match: shas and changed, and a conflict with paths", async () => {
    const { id } = await publishAs(bob, "<p>1</p>", { "a.json": "1", "b.json": "1" });
    const manifest = async () => ((await (await call(`/api/artifacts/${id}`, { headers: bob })).json()) as any).manifest;
    const v1 = await manifest();
    const save = (path: string, text: string, ifMatch: Record<string, string | null>) =>
      send("POST", `/api/artifacts/${id}/versions`, bob, upload({ base_version: "1", if_match: JSON.stringify(ifMatch) }, { [path]: text }));
    const first = await save("a.json", "2", { "a.json": v1["a.json"].sha });
    expect(first.status).toBe(200);
    const a2 = (await manifest())["a.json"].sha;
    expect(await first.json()).toEqual({ version: 2, shas: { "a.json": a2 }, changed: [], url: `${cfg.publicAppOrigin}/a/${id}` });
    const second = (await (await save("b.json", "2", { "b.json": v1["b.json"].sha })).json()) as any;
    expect(second.version).toBe(3);
    expect(second.changed).toEqual([{ path: "a.json", sha256: a2 }]);
    const err = await errorOf(await save("a.json", "3", { "a.json": v1["a.json"].sha }), 409);
    expect(err).toMatchObject({ code: "conflict", live: 3, paths: [{ path: "a.json", expected: v1["a.json"].sha, actual: a2 }], changed: [{ path: "a.json", sha256: a2 }, { path: "b.json", sha256: second.shas["b.json"] }] });
  });

  test("strict refuses what it would otherwise repair; types names a file's type", async () => {
    const { id } = await publishAs(bob, "<p>1</p>");
    const republish = (fields: Record<string, string>, files: Record<string, string> = {}) =>
      send("POST", `/api/artifacts/${id}/versions`, bob, upload({ base_version: "1", ...fields }, files));
    expect((await errorOf(await republish({ strict: "true", page: "<p>2</p>" }), 400)).code).toBe("not_a_document");
    expect((await errorOf(await republish({ strict: "true" }, { notes: "x" }), 400)).code).toBe("bad_type");
    expect((await errorOf(await republish({ strict: "true", types: JSON.stringify({ "a.txt": "text/plain;charset=utf-8" }) }, { "a.txt": "x" }), 400)).code).toBe("bad_type");
    const textAsImage = { strict: "true", types: JSON.stringify({ "a.png": "image/png" }), text: JSON.stringify(["a.png"]) };
    expect((await errorOf(await republish(textAsImage, { "a.png": "x" }), 400)).code).toBe("bad_type");
    const ok = await republish({ strict: "true", page: "<!doctype html><p>2</p>", types: JSON.stringify({ notes: "text/plain" }) }, { notes: "x" });
    expect(ok.status).toBe(200);
    expect((await call(`/api/artifacts/${id}/files/notes`, { headers: bob })).headers.get("content-type")).toContain("text/plain");
    const malformed: [string, Record<string, string>, Record<string, string>][] = [
      ["if_match not an object", { if_match: "[1]" }, {}],
      ["if_match value not a sha or null", { if_match: JSON.stringify({ "a.txt": 5 }) }, { "a.txt": "x" }],
      ["types not an object", { types: '"text/plain"' }, {}],
      ["types for a path that is not a file part", { types: JSON.stringify({ "b.txt": "text/plain" }) }, { "a.txt": "x" }],
      ["strict not true", { strict: "yes" }, {}],
      ["text not an array", { text: '"a.txt"' }, { "a.txt": "x" }],
      ["text for a path that is not a file part", { text: JSON.stringify(["b.txt"]) }, { "a.txt": "x" }],
    ];
    for (const [label, fields, files] of malformed) {
      const res = await send("POST", `/api/artifacts/${id}/versions`, bob, upload({ base_version: "2", ...fields }, files));
      expect([label, (await errorOf(res, 400)).code]).toEqual([label, "bad_request"]);
    }
  });

  test("too many files names the limit", async () => {
    const small = loadConfig({
      FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "gw-key", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir,
      FOLIO_APP_PORT: "0", FOLIO_CONTENT_PORT: "0", FOLIO_LIMIT_FILES_PER_VERSION: "2",
    });
    srv.stop();
    srv = startQuietServer(small);
    base = `http://127.0.0.1:${srv.app.port}`;
    const err = await errorOf(await send("POST", "/api/artifacts", bob, upload({ page: "<p>x</p>" }, { "a.txt": "a", "b.txt": "b" })), 400);
    expect(err).toMatchObject({ code: "too_many_files", max: 2 });
  });

  test("a file's media type comes from its path, whatever the part declares", async () => {
    const declared = new File(["<svg/>"], "i.svg", { type: "text/plain" });
    const { id } = await publishAs(bob, "<p>x</p>", { "i.svg": declared, "blob.xyz": "x" });
    const type = async (path: string) => (await call(`/api/artifacts/${id}/files/${path}`, { headers: bob })).headers.get("content-type");
    expect(await type("i.svg")).toContain("image/svg+xml");
    expect(await type("blob.xyz")).toContain("application/octet-stream");
  });
});

describe("cross-site requests", () => {
  test("a gateway user's write from another site is refused", async () => {
    const form = () => upload({ page: "<p>x</p>" });
    const site = await send("POST", "/api/artifacts", { ...bob, "Sec-Fetch-Site": "cross-site" }, form());
    expect((await errorOf(site, 403)).code).toBe("cross_site");
    const origin = await send("POST", "/api/artifacts", { ...bob, Origin: "https://evil.example" }, form());
    expect((await errorOf(origin, 403)).code).toBe("cross_site");
    const sameSite = await send("POST", "/api/artifacts", { ...bob, "Sec-Fetch-Site": "same-site" }, form());
    expect((await errorOf(sameSite, 403)).code).toBe("cross_site");
    for (const method of ["PUT", "DELETE"]) {
      const res = await send(method, "/api/artifacts/x/grants", { ...bob, Origin: "https://evil.example" });
      expect((await errorOf(res, 403)).code).toBe("cross_site");
    }

    // Nothing was created.
    expect(((await (await call("/api/artifacts", { headers: bob })).json()) as any).items).toEqual([]);
  });

  test("the app opened at another address of this server is refused, and told the address to open", async () => {
    // The page came from this very server under another name (127.0.0.1 instead of the configured
    // localhost): its Origin is the address the request went to. Refused all the same.
    const elsewhere = await send("POST", "/api/artifacts", { ...bob, Origin: base, "Sec-Fetch-Site": "same-origin" }, upload({ page: "x" }));
    expect(await errorOf(elsewhere, 403)).toEqual({ code: "cross_site", message: `open TraceFolio at ${cfg.publicAppOrigin}` });
    // Another site, and a page on the content port, get the plain refusal.
    for (const origin of ["https://evil.example", contentBase, "null"]) {
      const res = await send("POST", "/api/artifacts", { ...bob, Origin: origin }, upload({ page: "x" }));
      expect(await errorOf(res, 403)).toEqual({ code: "cross_site", message: "this request did not come from the TraceFolio app" });
    }
    expect(((await (await call("/api/artifacts", { headers: bob })).json()) as any).items).toEqual([]);
  });

  test("the check runs before sign-in is resolved, for every method but GET, HEAD and OPTIONS", async () => {
    // No viewer at all: refused as cross-site, not as unsigned-in.
    const anon = await send("POST", "/api/artifacts", { Origin: "https://evil.example" }, upload({ page: "x" }));
    expect((await errorOf(anon, 403)).code).toBe("cross_site");
    const patch = await send("PATCH", "/api/artifacts/x", { ...bob, "Sec-Fetch-Site": "cross-site" });
    expect((await errorOf(patch, 403)).code).toBe("cross_site");
    // A bearer header is exempt (a page cannot send one); a bad token is then simply not signed in.
    const badBearer = await send("POST", "/api/artifacts", { Authorization: "Bearer folio_nope", Origin: "https://evil.example" }, upload({ page: "x" }));
    expect((await errorOf(badBearer, 401)).code).toBe("unauthorized");
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      const res = await send(method, "/api/artifacts", { ...bob, Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" });
      expect(res.status).not.toBe(403);
    }
  });

  test("the app's own page, no header, and an agent all pass; reads are never blocked", async () => {
    const same = await send("POST", "/api/artifacts", { ...bob, "Sec-Fetch-Site": "same-origin", Origin: cfg.publicAppOrigin }, upload({ page: "x" }));
    expect(same.status).toBe(201);
    const agentCall = await send("POST", "/api/artifacts", { ...asAgent(), "Sec-Fetch-Site": "cross-site" }, upload({ page: "x" }));
    expect(agentCall.status).toBe(201);
    const read = await call("/api/artifacts", { headers: { ...bob, "Sec-Fetch-Site": "cross-site" } });
    expect(read.status).toBe(200);
  });
});

describe("listing", () => {
  test("scopes: mine vs shared for Alice", async () => {
    const bobsShared = await publishAs(bob, "<title>shared</title>");
    const bobsPrivate = await publishAs(bob, "<title>private</title>");
    const hers = await publishAs(alice, "<title>hers</title>");
    await send("PUT", `/api/artifacts/${bobsShared.id}/grants`, { ...bob, "Content-Type": "application/json" },
      JSON.stringify({ grants: [{ principal: "user:alice", level: "view" }] }));

    const ids = async (headers: Record<string, string>, query = "") =>
      ((await (await call(`/api/artifacts${query}`, { headers })).json()) as any).items.map((a: any) => a.id).sort();
    expect(await ids(alice)).toEqual([hers.id]); // default scope is mine
    expect(await ids(alice, "?scope=mine")).toEqual([hers.id]);
    expect(await ids(alice, "?scope=shared")).toEqual([bobsShared.id]);
    expect(await ids(alice, "?scope=all")).toEqual([hers.id, bobsShared.id].sort());
    expect(await ids(bob, "?scope=mine")).toEqual([bobsShared.id, bobsPrivate.id].sort());
    expect(await ids(bob, "?scope=shared")).toEqual([]);
    expect(await ids(asAgent(), "?scope=mine")).toEqual([bobsShared.id, bobsPrivate.id].sort()); // an agent lists its owner's
  });

  test("search, paging and bad parameters", async () => {
    for (const title of ["alpha", "beta", "gamma"]) await publishAs(bob, `<title>${title}</title>`);
    const titles = (r: any) => r.items.map((a: any) => a.title);
    const q = (await (await call("/api/artifacts?q=amm", { headers: bob })).json()) as any;
    expect(titles(q)).toEqual(["gamma"]);

    const first = (await (await call("/api/artifacts?limit=2", { headers: bob })).json()) as any;
    expect(titles(first)).toEqual(["gamma", "beta"]);
    expect(typeof first.next).toBe("string");
    const second = (await (await call(`/api/artifacts?limit=2&cursor=${first.next}`, { headers: bob })).json()) as any;
    expect(titles(second)).toEqual(["alpha"]);
    expect(second.next).toBeNull();

    expect((await errorOf(await call("/api/artifacts?cursor=garbage", { headers: bob }), 400)).code).toBe("bad_cursor");
    for (const query of ["scope=everything", "limit=0", "limit=abc", "limit=201"]) {
      expect([query, (await errorOf(await call(`/api/artifacts?${query}`, { headers: bob }), 400)).code]).toEqual([query, "bad_request"]);
    }
    expect((await call("/api/artifacts?limit=200", { headers: bob })).status).toBe(200);
  });

  test("pins: pin, list pinned, unpin; a viewer pins only what they can see", async () => {
    const mine = await publishAs(bob, "<title>one</title>");
    await publishAs(bob, "<title>two</title>");
    expect(await (await send("POST", `/api/artifacts/${mine.id}/pin`, bob)).json()).toEqual({ pinned: true });
    await send("POST", `/api/artifacts/${mine.id}/pin`, bob); // idempotent
    const pinned = async () => ((await (await call("/api/artifacts?scope=pinned", { headers: bob })).json()) as any).items.map((a: any) => a.id);
    expect(await pinned()).toEqual([mine.id]);
    const shown = async (headers: Record<string, string>) => ((await (await call(`/api/artifacts/${mine.id}`, { headers })).json()) as any).pinned;
    expect(await shown(bob)).toBe(true);
    expect(await shown(asAgent())).toBe(true); // an agent's pins are those of the user it acts for
    await errorOf(await send("POST", `/api/artifacts/${mine.id}/pin`, alice), 404);
    expect(await (await send("DELETE", `/api/artifacts/${mine.id}/pin`, bob)).json()).toEqual({ pinned: false });
    expect(await pinned()).toEqual([]);
    expect(await shown(bob)).toBe(false);
  });
});

describe("view tokens", () => {
  test("mint a token, open the page on the content port; v picks the version", async () => {
    const { id } = await publishAs(bob, "<title>one</title><p>first</p>");
    await send("POST", `/api/artifacts/${id}/versions`, bob, upload({ base_version: "1", page: "<title>one</title><p>second</p>" }));

    const mint = async (query = "") => {
      const res = await send("POST", `/api/artifacts/${id}/view-token${query}`, bob);
      expect(res.status).toBe(200);
      return (await res.json()) as { src: string; version: number; expiresAt: string };
    };
    const current = await mint();
    expect(current.version).toBe(2);
    expect(current.src.startsWith(`${cfg.publicContentOrigin}/v/`)).toBe(true);
    expect(current.src.endsWith("/index.html")).toBe(true);
    expect(new Date(current.expiresAt).getTime()).toBeGreaterThan(Date.now());

    const page = await fetch(current.src.replace(cfg.publicContentOrigin, contentBase));
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("second");
    const old = await mint("?v=1");
    expect(old.version).toBe(1);
    expect(await (await fetch(old.src.replace(cfg.publicContentOrigin, contentBase))).text()).toContain("first");

    await errorOf(await send("POST", `/api/artifacts/${id}/view-token?v=99`, bob), 404);
    expect((await errorOf(await send("POST", `/api/artifacts/${id}/view-token?v=x`, bob), 400)).code).toBe("bad_request");
    await errorOf(await send("POST", `/api/artifacts/${id}/view-token`, alice), 404);
  });
});

describe("server start", () => {
  test("temp files older than an hour are swept at start, younger ones kept", async () => {
    srv.stop();
    const tmp = join(dir, "tmp");
    mkdirSync(tmp, { recursive: true });
    writeFileSync(join(tmp, "old"), "x");
    writeFileSync(join(tmp, "young"), "x");
    const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
    utimesSync(join(tmp, "old"), twoHoursAgo, twoHoursAgo);

    srv = startQuietServer(cfg);
    expect(existsSync(join(tmp, "old"))).toBe(false);
    expect(existsSync(join(tmp, "young"))).toBe(true);
  });
});

describe("multipart body size", () => {
  // fetch fills in the real Content-Length, so a lying one needs a raw request. The server answers
  // from the headers alone, before reading any body.
  async function rawPost(path: string, contentLength: string | null): Promise<string> {
    const lines = [
      `POST ${path} HTTP/1.1`, `Host: 127.0.0.1:${srv.app.port}`, "Folio-Gateway-Key: gw-key", "Remote-User: bob",
      "Content-Type: multipart/form-data; boundary=x", ...(contentLength === null ? [] : [`Content-Length: ${contentLength}`]),
      "Connection: close", "", "",
    ];
    return new Promise((resolve, reject) => {
      let reply = "";
      const socket = connect(Number(srv.app.port), "127.0.0.1", () => socket.write(lines.join("\r\n")));
      socket.on("data", (chunk) => (reply += chunk.toString()));
      socket.on("error", reject);
      socket.on("close", () => resolve(reply));
    });
  }

  test("a multipart body over 256 MiB, or of unknown length, is refused before it is read", async () => {
    const { id } = await publishAs(bob);
    for (const path of ["/api/artifacts", `/api/artifacts/${id}/versions`]) {
      const tooBig = await rawPost(path, String(256 * 2 ** 20 + 1));
      expect(tooBig).toStartWith("HTTP/1.1 413");
      expect(tooBig).toContain('"code":"too_large"');
      const unknown = await rawPost(path, null);
      expect(unknown).toStartWith("HTTP/1.1 413");
      expect(unknown).toContain('"code":"too_large"');
    }
  });

  test("a chunked multipart body has no Content-Length and is refused", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("--x--\r\n"));
        controller.close();
      },
    });
    const res = await fetch(base + "/api/artifacts", {
      method: "POST", headers: { ...bob, "Content-Type": "multipart/form-data; boundary=x" }, body, duplex: "half",
    } as RequestInit);
    expect((await errorOf(res, 413)).code).toBe("too_large");
  });
});

describe("JSON body size", () => {
  const MAX = 32 * 2 ** 20;
  // A page can push anything it likes through the shell to these three routes.
  async function routes(): Promise<{ method: string; path: string }[]> {
    const res = await send("POST", "/api/artifacts", bob, upload({ page: "<title>J</title>", capabilities: JSON.stringify({ downloads: {} }) }));
    const { id } = (await res.json()) as { id: string };
    return [
      { method: "POST", path: `/api/artifacts/${id}/runtime` },
      { method: "POST", path: `/api/artifacts/${id}/downloads/check?v=1` },
      { method: "PUT", path: `/api/artifacts/${id}/grants` },
    ];
  }

  test("a Content-Length over 32 MiB is refused 413 from the headers alone", async () => {
    for (const { method, path } of await routes()) {
      const reply = await new Promise<string>((resolve, reject) => {
        let text = "";
        const socket = connect(Number(srv.app.port), "127.0.0.1", () => socket.write([
          `${method} ${path} HTTP/1.1`, `Host: 127.0.0.1:${srv.app.port}`, "Folio-Gateway-Key: gw-key", "Remote-User: bob",
          "Content-Type: application/json", `Content-Length: ${MAX + 1}`, "Connection: close", "", "",
        ].join("\r\n")));
        socket.on("data", (chunk) => (text += chunk.toString()));
        socket.on("error", reject);
        socket.on("close", () => resolve(text));
      });
      expect(reply).toStartWith("HTTP/1.1 413");
      expect(reply).toContain('{"error":{"code":"too_large"');
    }
  });

  test("a chunked body is refused 413 once it passes 32 MiB; one under it is read", async () => {
    const chunk = new Uint8Array(2 ** 20).fill(0x20); // JSON whitespace
    const body = (mib: number, tail: string) => new ReadableStream<Uint8Array>({
      pull(controller) {
        if (mib-- > 0) controller.enqueue(chunk);
        else {
          controller.enqueue(new TextEncoder().encode(tail));
          controller.close();
        }
      },
    });
    for (const { method, path } of await routes()) {
      // The server answers without reading the rest, so the connection is not reused for the next request.
      const big = await fetch(base + path, {
        method, headers: { ...bob, "Content-Type": "application/json", Connection: "close" }, body: body(33, "{}"), duplex: "half", keepalive: false,
      } as RequestInit);
      expect((await errorOf(big, 413)).code).toBe("too_large");
    }
    // Just under the cap is read as JSON (a runtime call with no v is refused for that, not for its size).
    const [runtime] = await routes();
    const fits = await fetch(base + runtime!.path, { method: "POST", headers: { ...bob, "Content-Type": "application/json" }, body: body(31, "{}"), duplex: "half" } as RequestInit);
    expect((await errorOf(fits, 400)).message).toBe("v is required");
  });
});
