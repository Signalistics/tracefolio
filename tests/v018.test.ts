import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { startServer, type RunningServer } from "../src/server";

const GW_KEY = "a".repeat(64);
const ALICE = { "Remote-User": "alice", "Folio-Gateway-Key": GW_KEY };
const BOB = { "Remote-User": "bob", "Folio-Gateway-Key": GW_KEY };

let dir: string;
let srv: RunningServer;
let app: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "folio-v018-"));
  const cfg = loadConfig({
    FOLIO_DATA_DIR: dir,
    FOLIO_APP_PORT: "0",
    FOLIO_CONTENT_PORT: "0",
    FOLIO_SIGNING_KEY: "0".repeat(64),
    FOLIO_GATEWAY_KEY: GW_KEY,
    FOLIO_PUBLIC_APP_ORIGIN: "http://127.0.0.1:8796",
    FOLIO_PUBLIC_CONTENT_ORIGIN: "http://127.0.0.1:8797",
    FOLIO_AUTH: "gateway",
    FOLIO_TRUST_PROXY: "1",
  });
  srv = startServer(cfg);
  app = `http://127.0.0.1:${srv.app.port}`;
});

afterAll(async () => {
  await srv.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function publishHtml(html: string, headers: Record<string, string>, title = "Test"): Promise<string> {
  const form = new FormData();
  form.set("page", html);
  form.set("title", title);
  const res = await fetch(`${app}/api/artifacts`, { method: "POST", headers, body: form });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

describe("v0.18.0 features", () => {
  test("version diff compares two versions and rejects bad params", async () => {
    const id = await publishHtml("<title>Diff</title><p>line one</p><p>line two</p>", ALICE);
    const form = new FormData();
    form.set("base_version", "1");
    form.set("page", "<title>Diff</title><p>line one</p><p>line two updated</p><p>line three</p>");
    const pub = await fetch(`${app}/api/artifacts/${id}/versions`, { method: "POST", headers: ALICE, body: form });
    expect(pub.status).toBe(200);

    const res = await fetch(`${app}/api/artifacts/${id}/diff?from=1&to=2`, { headers: ALICE });
    expect(res.status).toBe(200);
    const data = await res.json() as { summary: { modified: number; additions: number; deletions: number }; files: { path: string; status: string }[] };
    expect(data.summary.modified).toBe(1);
    expect(data.summary.additions).toBeGreaterThanOrEqual(1);
    expect(data.summary.deletions).toBeGreaterThanOrEqual(1);
    expect(data.files[0]?.path).toBe("index.html");

    const outsider = await fetch(`${app}/api/artifacts/${id}/diff?from=1&to=2`, { headers: BOB });
    expect(outsider.status).toBe(404);
  });

  test("tags normalize, filter, and expose availableTags", async () => {
    const a = await publishHtml("<title>Alpha</title><p>a</p>", ALICE, "Alpha");
    const b = await publishHtml("<title>Beta</title><p>b</p>", ALICE, "Beta");

    const setRes = await fetch(`${app}/api/artifacts/${a}/tags`, {
      method: "PUT",
      headers: { ...ALICE, "Content-Type": "application/json" },
      body: JSON.stringify({ tags: [" Design ", "Q4 Plan", "design"] }),
    });
    expect(setRes.status).toBe(200);
    expect((await setRes.json()) as { artifactId: string; tags: string[] }).toEqual({ artifactId: a, tags: ["design", "q4-plan"] });

    const filtered = await fetch(`${app}/api/artifacts?scope=mine&tag=q4-plan`, { headers: ALICE });
    const body = await filtered.json() as { items: { id: string; tags: string[] }[]; availableTags: { tag: string; count: number }[] };
    expect(body.items.map((i) => i.id)).toEqual([a]);
    expect(body.items[0]?.tags).toEqual(["design", "q4-plan"]);
    expect(body.availableTags.some((t) => t.tag === "q4-plan")).toBe(true);

    const sorted = await fetch(`${app}/api/artifacts?scope=mine&sort=title`, { headers: ALICE });
    const sortedBody = await sorted.json() as { items: { title: string }[] };
    const titles = sortedBody.items.map((i) => i.title);
    expect(titles.indexOf("Alpha")).toBeLessThan(titles.indexOf("Beta"));
    expect(b).toBeTruthy();
  });

  test("FTS5 full-text search indexes page body and comments", async () => {
    const id = await publishHtml("<title>Searchable</title><p>uniquephoenixtoken in body</p>", ALICE, "Searchable");
    const hitBody = await fetch(`${app}/api/artifacts?scope=mine&q=uniquephoenixtoken`, { headers: ALICE });
    const bodyRes = await hitBody.json() as { items: { id: string }[] };
    expect(bodyRes.items.map((i) => i.id)).toContain(id);

    const cRes = await fetch(`${app}/api/artifacts/${id}/comments`, {
      method: "POST",
      headers: { ...ALICE, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "discussion about zebracommentneedle", version: 1 }),
    });
    expect(cRes.status).toBe(201);

    const hitComment = await fetch(`${app}/api/artifacts?scope=mine&q=zebracommentneedle`, { headers: ALICE });
    const commentRes = await hitComment.json() as { items: { id: string }[] };
    expect(commentRes.items.map((i) => i.id)).toContain(id);

    // Safe on punctuation-heavy query
    const punct = await fetch(`${app}/api/artifacts?scope=mine&q=%22%27*()`, { headers: ALICE });
    expect(punct.status).toBe(200);
  });

  test("nested collections inherit access, build breadcrumbs, and block cycles", async () => {
    const rootRes = await fetch(`${app}/api/collections`, {
      method: "POST",
      headers: { ...ALICE, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Root Folder" }),
    });
    expect(rootRes.status).toBe(201);
    const rootId = ((await rootRes.json()) as { collection: { id: string } }).collection.id;

    const childRes = await fetch(`${app}/api/collections`, {
      method: "POST",
      headers: { ...ALICE, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Sub Folder", parentId: rootId }),
    });
    expect(childRes.status).toBe(201);
    const child = ((await childRes.json()) as { collection: { id: string; parentId: string; breadcrumbs: { id: string; title: string }[] } }).collection;
    expect(child.parentId).toBe(rootId);
    expect(child.breadcrumbs.map((b) => b.title)).toEqual(["Root Folder", "Sub Folder"]);

    // Cycle check: cannot move root into its own child
    const cycleRes = await fetch(`${app}/api/collections/${rootId}`, {
      method: "PATCH",
      headers: { ...ALICE, "Content-Type": "application/json" },
      body: JSON.stringify({ parentId: child.id }),
    });
    expect(cycleRes.status).toBe(400);

    // Put an artifact in the child collection
    const artId = await publishHtml("<title>Nested</title><p>inside child</p>", ALICE, "Nested");
    const moveRes = await fetch(`${app}/api/artifacts/${artId}/collection`, {
      method: "PUT",
      headers: { ...ALICE, "Content-Type": "application/json" },
      body: JSON.stringify({ collectionId: child.id }),
    });
    expect(moveRes.status).toBe(200);

    // Bob cannot see it yet
    expect((await fetch(`${app}/api/artifacts/${artId}`, { headers: BOB })).status).toBe(404);

    // Share ROOT with Bob (view) -> inherits down to Sub Folder AND Nested artifact!
    const grantRes = await fetch(`${app}/api/collections/${rootId}/grants`, {
      method: "PUT",
      headers: { ...ALICE, "Content-Type": "application/json" },
      body: JSON.stringify({ grants: [{ principal: "user:bob", level: "view" }] }),
    });
    expect(grantRes.status).toBe(200);
    expect((await fetch(`${app}/api/collections/${child.id}`, { headers: BOB })).status).toBe(200);
    expect((await fetch(`${app}/api/artifacts/${artId}`, { headers: BOB })).status).toBe(200);

    // Deleting Root promotes Sub Folder to root and revokes Bob's inherited access
    const delRes = await fetch(`${app}/api/collections/${rootId}`, { method: "DELETE", headers: ALICE });
    expect(delRes.status).toBe(200);
    expect((await fetch(`${app}/api/collections/${child.id}`, { headers: BOB })).status).toBe(404);
    expect((await fetch(`${app}/api/artifacts/${artId}`, { headers: BOB })).status).toBe(404);
    const promoted = ((await (await fetch(`${app}/api/collections/${child.id}`, { headers: ALICE })).json()) as { collection: { parentId: string | null } }).collection;
    expect(promoted.parentId).toBeNull();
  });
});
