import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config";
import { countCollectionsOwnedBy, countGrantsToUser, levelFor, transferArtifacts } from "../src/domain/access";
import { accessEpoch } from "../src/domain/artifacts";
import { onChange } from "../src/domain/changes";
import { createAgentToken } from "../src/domain/tokens";
import type { RunningServer } from "../src/server";
import { startQuietServer } from "./support/servers";

let dir: string;
let cfg: Config;
let srv: RunningServer;
let base: string;
let bobAgent: string;
let aliceAgent: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-collections-"));
  cfg = loadConfig({
    FOLIO_AUTH: "gateway",
    FOLIO_GATEWAY_KEY: "gw-key",
    FOLIO_TOKEN_SECRET: "s".repeat(32),
    FOLIO_DATA: dir,
    FOLIO_APP_PORT: "0",
    FOLIO_CONTENT_PORT: "0",
  });
  srv = startQuietServer(cfg);
  base = `http://127.0.0.1:${srv.app.port}`;
  bobAgent = createAgentToken(srv.db, "bob-bot", "bob");
  aliceAgent = createAgentToken(srv.db, "alice-bot", "alice");
});

afterEach(async () => {
  await srv.stop();
  await rm(dir, { recursive: true, force: true });
});

const gateway = (user: string, groups = ""): Record<string, string> => ({
  "Folio-Gateway-Key": "gw-key",
  "Remote-User": user,
  ...(groups ? { "Remote-Groups": groups } : {}),
});
const bob = gateway("bob");
const alice = gateway("alice");
const carol = gateway("carol", "design");
const aliceAsAgent = (): Record<string, string> => ({ Authorization: `Bearer ${aliceAgent}` });
const bobAsAgent = (): Record<string, string> => ({ Authorization: `Bearer ${bobAgent}` });

const jsonHeaders = (h: Record<string, string>) => ({ ...h, "Content-Type": "application/json" });
const call = (path: string, init: RequestInit = {}) => fetch(base + path, init);

async function createCol(headers: Record<string, string>, title: string, description?: string) {
  const res = await call("/api/collections", {
    method: "POST",
    headers: jsonHeaders(headers),
    body: JSON.stringify({ title, ...(description !== undefined ? { description } : {}) }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { collection: any }).collection;
}

async function publishArt(
  headers: Record<string, string>,
  title: string,
  collectionId?: string,
) {
  const form = new FormData();
  form.set("page", `<title>${title}</title><h1>${title}</h1>`);
  if (collectionId !== undefined) form.set("collection_id", collectionId);
  const res = await call("/api/artifacts", { method: "POST", headers, body: form });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; version: number; url: string };
}

async function moveArt(headers: Record<string, string>, artifactId: string, collectionId: string | null) {
  return call(`/api/artifacts/${artifactId}/collection`, {
    method: "PUT",
    headers: jsonHeaders(headers),
    body: JSON.stringify({ collectionId }),
  });
}

async function setColGrants(headers: Record<string, string>, colId: string, grants: { principal: string; level: string }[]) {
  return call(`/api/collections/${colId}/grants`, {
    method: "PUT",
    headers: jsonHeaders(headers),
    body: JSON.stringify({ grants }),
  });
}

describe("collections CRUD & lifecycle", () => {
  test("create, get, rename/update, list, and delete unfiles artifacts without deleting them", async () => {
    const col = await createCol(bob, "Q4 Decks", "Board slides and notes");
    expect(col.owner).toBe("bob");
    expect(col.title).toBe("Q4 Decks");
    expect(col.description).toBe("Board slides and notes");
    expect(col.artifactCount).toBe(0);
    expect(col.canManage).toBe(true);
    expect(col.canAdd).toBe(true);
    expect(col.url).toBe(`${cfg.publicAppOrigin}/c/${col.id}`);

    const a1 = await publishArt(bob, "Deck 1", col.id);
    const a2 = await publishArt(bob, "Unfiled Page");

    // Rename & edit description
    const patched = await call(`/api/collections/${col.id}`, {
      method: "PATCH",
      headers: jsonHeaders(bob),
      body: JSON.stringify({ title: "Q4 Strategy", description: null }),
    });
    expect(patched.status).toBe(200);
    const patchedBody = (await patched.json()) as { collection: any };
    expect(patchedBody.collection.title).toBe("Q4 Strategy");
    expect(patchedBody.collection.description).toBeNull();
    expect(patchedBody.collection.artifactCount).toBe(1);

    // Move a2 into col
    const moved = await moveArt(bob, a2.id, col.id);
    expect(moved.status).toBe(200);
    expect(((await moved.json()) as any).collection).toEqual({ id: col.id, title: "Q4 Strategy" });

    // List inside collection
    const inside = await (await call(`/api/artifacts?collection=${col.id}`, { headers: bob })).json() as any;
    expect(inside.items.map((x: any) => x.id).sort()).toEqual([a1.id, a2.id].sort());

    // Delete collection -> unfiles both artifacts, keeps them live, bumps access_epoch
    const epochBefore = accessEpoch(srv.db, a1.id);
    const events: string[] = [];
    const unsub = onChange((artId, ev) => {
      if (artId === a1.id) events.push(ev.type);
    });
    const del = await call(`/api/collections/${col.id}`, { method: "DELETE", headers: bob });
    unsub();
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ deleted: true, unfiled: 2 });
    expect(accessEpoch(srv.db, a1.id)).toBe(epochBefore + 1);
    expect(events).toEqual(["access"]);

    // Artifacts still exist and are now unfiled
    const shown = await (await call(`/api/artifacts/${a1.id}`, { headers: bob })).json() as any;
    expect(shown.artifact.id).toBe(a1.id);
    expect(shown.artifact.collectionId).toBeNull();
    expect(shown.collection).toBeNull();
  });

  test("validation rejects empty titles, oversized fields, and unknown body keys", async () => {
    const empty = await call("/api/collections", {
      method: "POST",
      headers: jsonHeaders(bob),
      body: JSON.stringify({ title: "   " }),
    });
    expect(empty.status).toBe(400);

    const extra = await call("/api/collections", {
      method: "POST",
      headers: jsonHeaders(bob),
      body: JSON.stringify({ title: "Ok", bogus: true }),
    });
    expect(extra.status).toBe(400);

    const tooLong = await call("/api/collections", {
      method: "POST",
      headers: jsonHeaders(bob),
      body: JSON.stringify({ title: "x".repeat(121) }),
    });
    expect(tooLong.status).toBe(400);
  });

  test("creating typed and video artifacts directly into a collection works and enforces permissions", async () => {
    const col = await createCol(bob, "Reports");
    const typed = await call("/api/artifacts/typed", {
      method: "POST",
      headers: jsonHeaders(bob),
      body: JSON.stringify({ type: "docs", title: "Spec", collectionId: col.id }),
    });
    expect(typed.status).toBe(201);
    const typedBody = (await typed.json()) as { id: string };
    const shownTyped = await (await call(`/api/artifacts/${typedBody.id}`, { headers: bob })).json() as any;
    expect(shownTyped.collection.id).toBe(col.id);

    const video = await call("/api/artifacts/video", {
      method: "POST",
      headers: jsonHeaders(bob),
      body: JSON.stringify({ filename: "demo.mp4", contentType: "video/mp4", size: 1024, collectionId: col.id }),
    });
    expect(video.status).toBe(201);
    const videoBody = (await video.json()) as { artifact: { id: string } };
    const shownVideo = await (await call(`/api/artifacts/${videoBody.artifact.id}`, { headers: bob })).json() as any;
    expect(shownVideo.collection.id).toBe(col.id);

    // Alice cannot create into Bob's private collection (404, no leak)
    const denied = await call("/api/artifacts/typed", {
      method: "POST",
      headers: jsonHeaders(alice),
      body: JSON.stringify({ type: "docs", title: "Sneaky", collectionId: col.id }),
    });
    expect(denied.status).toBe(404);
  });
});

describe("inherited sharing & access control", () => {
  test("collection grants inherit down to member artifacts for user, group, everyone, and respect agent no-group rule", async () => {
    const col = await createCol(bob, "Design Kit");
    const art = await publishArt(bob, "Tokens", col.id);

    // Before sharing, alice and carol get 404 on both collection and artifact
    expect((await call(`/api/collections/${col.id}`, { headers: alice })).status).toBe(404);
    expect((await call(`/api/artifacts/${art.id}`, { headers: alice })).status).toBe(404);

    // Share with user:alice (comment) and group:design (admin)
    const epochBefore = accessEpoch(srv.db, art.id);
    const grantRes = await setColGrants(bob, col.id, [
      { principal: "user:alice", level: "comment" },
      { principal: "group:design", level: "admin" },
    ]);
    expect(grantRes.status).toBe(200);
    expect(accessEpoch(srv.db, art.id)).toBe(epochBefore + 1);

    // Alice gets comment level on artifact and can post comments, but cannot publish
    const aliceShow = await (await call(`/api/artifacts/${art.id}`, { headers: alice })).json() as any;
    expect(aliceShow.level).toBe("comment");
    expect(aliceShow.openComments).toBe(0);
    expect(aliceShow.collection.id).toBe(col.id);

    const commentRes = await call(`/api/artifacts/${art.id}/comments`, {
      method: "POST",
      headers: jsonHeaders(alice),
      body: JSON.stringify({ text: "Looks sharp", version: 1 }),
    });
    expect(commentRes.status).toBe(201);

    // Carol (group:design) gets admin level and can republish
    const carolShow = await (await call(`/api/artifacts/${art.id}`, { headers: carol })).json() as any;
    expect(carolShow.level).toBe("admin");
    expect(carolShow.canEdit).toBe(true);

    // Agent acting for alice gets user:alice grant, NOT group grants
    const aliceAgentShow = await call(`/api/artifacts/${art.id}`, { headers: aliceAsAgent() });
    expect(aliceAgentShow.status).toBe(200);

    // Group-only grant must not reach an agent acting for a member of that group
    const carolAgent = createAgentToken(srv.db, "carol-bot", "carol");
    const carolAgentShow = await call(`/api/artifacts/${art.id}`, {
      headers: { Authorization: `Bearer ${carolAgent}` },
    });
    expect(carolAgentShow.status).toBe(404);

    // Revoking collection grants immediately revokes inherited access and bumps epoch
    const epoch2 = accessEpoch(srv.db, art.id);
    const revokeRes = await setColGrants(bob, col.id, []);
    expect(revokeRes.status).toBe(200);
    expect(accessEpoch(srv.db, art.id)).toBe(epoch2 + 1);
    expect((await call(`/api/artifacts/${art.id}`, { headers: alice })).status).toBe(404);
    expect((await call(`/api/artifacts/${art.id}`, { headers: carol })).status).toBe(404);
  });

  test("effective level is max(direct grant, inherited collection grant)", async () => {
    const col = await createCol(bob, "Shared");
    const art = await publishArt(bob, "Doc", col.id);

    // Direct view + collection admin -> admin
    await call(`/api/artifacts/${art.id}/grants`, {
      method: "PUT",
      headers: jsonHeaders(bob),
      body: JSON.stringify({ grants: [{ principal: "user:alice", level: "view" }] }),
    });
    await setColGrants(bob, col.id, [{ principal: "user:alice", level: "admin" }]);
    expect(levelFor(srv.db, { kind: "user", name: "alice", groups: [] }, art.id)).toBe("admin");

    // Direct admin + collection view -> admin
    await call(`/api/artifacts/${art.id}/grants`, {
      method: "PUT",
      headers: jsonHeaders(bob),
      body: JSON.stringify({ grants: [{ principal: "user:alice", level: "admin" }] }),
    });
    await setColGrants(bob, col.id, [{ principal: "user:alice", level: "view" }]);
    expect(levelFor(srv.db, { kind: "user", name: "alice", groups: [] }, art.id)).toBe("admin");
  });

  test("privilege escalation guards: non-owner cannot move artifact; collection editor can add own artifact; collection owner gets admin (not owner) and can unfile foreign artifact", async () => {
    const bobCol = await createCol(bob, "Team Folder");
    const bobArt = await publishArt(bob, "Bob Secret");
    const aliceCol = await createCol(alice, "Alice Public");
    await setColGrants(alice, aliceCol.id, [{ principal: "everyone", level: "view" }]);

    // Bob shares bobArt with alice at admin level (Editor)
    await call(`/api/artifacts/${bobArt.id}/grants`, {
      method: "PUT",
      headers: jsonHeaders(bob),
      body: JSON.stringify({ grants: [{ principal: "user:alice", level: "admin" }] }),
    });

    // Alice (only Editor, not owner) CANNOT move Bob's artifact into Alice's public collection
    const leakAttempt = await moveArt(alice, bobArt.id, aliceCol.id);
    expect(leakAttempt.status).toBe(403);

    // Bob shares bobCol with alice at view level -> alice CANNOT add her own artifact to bobCol
    await setColGrants(bob, bobCol.id, [{ principal: "user:alice", level: "view" }]);
    const aliceArt = await publishArt(alice, "Alice Draft");
    expect((await moveArt(alice, aliceArt.id, bobCol.id)).status).toBe(403);

    // Upgrade alice to admin on bobCol -> alice CAN add her own artifact to bobCol
    await setColGrants(bob, bobCol.id, [{ principal: "user:alice", level: "admin" }]);
    expect((await moveArt(alice, aliceArt.id, bobCol.id)).status).toBe(200);

    // Bob (collection owner) gets `admin` (Editor) on Alice's artifact, NOT `owner` (cannot delete Alice's artifact)
    const bobView = await (await call(`/api/artifacts/${aliceArt.id}`, { headers: bob })).json() as any;
    expect(bobView.level).toBe("admin");
    expect(bobView.canRemoveFromCollection).toBe(true);
    expect(bobView.canMove).toBe(false);
    expect((await call(`/api/artifacts/${aliceArt.id}`, { method: "DELETE", headers: bob })).status).toBe(403);

    // Bob (collection owner) CAN unfile Alice's artifact from Bob's collection
    const unfile = await moveArt(bob, aliceArt.id, null);
    expect(unfile.status).toBe(200);
    // Once unfiled, Bob no longer has access to Alice's artifact
    expect((await call(`/api/artifacts/${aliceArt.id}`, { headers: bob })).status).toBe(404);
  });

  test("private collection metadata is never leaked to a direct-shared viewer", async () => {
    const secretCol = await createCol(bob, "Secret Acquisition Plan");
    const art = await publishArt(bob, "Summary", secretCol.id);
    await call(`/api/artifacts/${art.id}/grants`, {
      method: "PUT",
      headers: jsonHeaders(bob),
      body: JSON.stringify({ grants: [{ principal: "user:alice", level: "view" }] }),
    });

    const shown = await (await call(`/api/artifacts/${art.id}`, { headers: alice })).json() as any;
    expect(shown.artifact.collectionId).toBeNull();
    expect(shown.collection).toBeNull();

    const listed = await (await call("/api/artifacts?scope=shared&unfiled=1", { headers: alice })).json() as any;
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0].id).toBe(art.id);
    expect(listed.items[0].collectionId).toBeNull();
    expect(listed.items[0].collection).toBeNull();
  });
});

describe("gallery scopes, unfiled filtering & ownership transfer", () => {
  test("unfiled=1 hides artifacts inside visible scope folders while keeping root unfiled and search flat", async () => {
    const col = await createCol(bob, "Games");
    const filed = await publishArt(bob, "Chess", col.id);
    const unfiled = await publishArt(bob, "Notes");

    // Root Mine with unfiled=1 only shows Notes
    const rootMine = await (await call("/api/artifacts?scope=mine&unfiled=1", { headers: bob })).json() as any;
    expect(rootMine.items.map((a: any) => a.id)).toEqual([unfiled.id]);

    // Collections for Mine shows Games with count 1
    const cols = await (await call("/api/collections?scope=mine", { headers: bob })).json() as any;
    expect(cols.collections).toHaveLength(1);
    expect(cols.collections[0].id).toBe(col.id);
    expect(cols.collections[0].artifactCount).toBe(1);

    // Flat search (without unfiled=1) finds Chess inside the folder and attaches collection ref
    const searched = await (await call("/api/artifacts?scope=mine&q=Chess", { headers: bob })).json() as any;
    expect(searched.items).toHaveLength(1);
    expect(searched.items[0].id).toBe(filed.id);
    expect(searched.items[0].collection).toEqual({ id: col.id, title: "Games", url: `${cfg.publicAppOrigin}/c/${col.id}` });

    // Share collection with alice -> defaultScope for alice becomes "shared"
    await setColGrants(bob, col.id, [{ principal: "user:alice", level: "view" }]);
    const def = await (await call("/api/default-scope", { headers: alice })).json() as any;
    expect(def.scope).toBe("shared");
    const aliceSharedCols = await (await call("/api/collections?scope=shared", { headers: alice })).json() as any;
    expect(aliceSharedCols.collections.map((c: any) => c.id)).toEqual([col.id]);
    const aliceSharedUnfiled = await (await call("/api/artifacts?scope=shared&unfiled=1", { headers: alice })).json() as any;
    expect(aliceSharedUnfiled.items).toEqual([]);

    // Pinned tab always includes pinned artifacts even when inside a folder
    await call(`/api/artifacts/${filed.id}/pin`, { method: "POST", headers: bob });
    const pinned = await (await call("/api/artifacts?scope=pinned", { headers: bob })).json() as any;
    expect(pinned.items.map((a: any) => a.id)).toEqual([filed.id]);
  });

  test("transferArtifacts transfers owned collections, drops redundant grants, and bumps epochs", async () => {
    const col = await createCol(bob, "Archive");
    const art = await publishArt(bob, "Old Doc", col.id);
    await setColGrants(bob, col.id, [{ principal: "user:alice", level: "view" }]);
    expect(countCollectionsOwnedBy(srv.db, "bob")).toBe(1);
    expect(countGrantsToUser(srv.db, "alice")).toBe(1);

    const moved = transferArtifacts(srv.db, "bob", "alice", () => true);
    expect(moved).toBe(1);
    expect(countCollectionsOwnedBy(srv.db, "bob")).toBe(0);
    expect(countCollectionsOwnedBy(srv.db, "alice")).toBe(1);
    expect(countGrantsToUser(srv.db, "alice")).toBe(0);

    // Bob lost access, Alice owns both collection and artifact
    expect((await call(`/api/collections/${col.id}`, { headers: bob })).status).toBe(404);
    const aliceCol = await (await call(`/api/collections/${col.id}`, { headers: alice })).json() as any;
    expect(aliceCol.collection.owner).toBe("alice");
    expect(aliceCol.grants).toEqual([]);
    expect((await call(`/api/artifacts/${art.id}`, { headers: alice })).status).toBe(200);
  });

  test("agent can create, share, and publish directly into a collection via Bearer token", async () => {
    const col = await createCol(bobAsAgent(), "Agent Runs");
    const art = await publishArt(bobAsAgent(), "Run 1", col.id);
    const res = await call(`/api/artifacts?collection=${col.id}`, { headers: bobAsAgent() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.items.map((x: any) => x.id)).toEqual([art.id]);
  });
});
