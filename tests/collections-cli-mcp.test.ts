import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { run } from "../src/cli/folio";
import { folioMcpServer } from "../src/cli/mcp";
import { createAgentToken } from "../src/domain/tokens";
import { cliEnv } from "./support/cli-env";
import { start, stop, type Running } from "./support/servers";

setDefaultTimeout(30_000);

const ID = /[0-9A-Za-z]{22}/;

let r: Running;
let bobToken: string;
let aliceToken: string;
let work: string;
let bobEnv: Record<string, string>;
let aliceEnv: Record<string, string>;
const open: Client[] = [];

beforeAll(async () => {
  r = await start();
  bobToken = createAgentToken(r.srv.db, "col-cli-bob", "bob");
  aliceToken = createAgentToken(r.srv.db, "col-cli-alice", "alice");
});

afterAll(() => stop(r));

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "folio-col-cli-"));
  const bobCfg = join(work, "bob-cfg");
  const aliceCfg = join(work, "alice-cfg");
  mkdirSync(bobCfg);
  mkdirSync(aliceCfg);
  bobEnv = cliEnv(bobCfg, { FOLIO_SERVER: r.app, FOLIO_TOKEN: bobToken });
  aliceEnv = cliEnv(aliceCfg, { FOLIO_SERVER: r.app, FOLIO_TOKEN: aliceToken });
});

afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
  await rm(work, { recursive: true, force: true });
});

async function cli(argv: string[], env = bobEnv) {
  let out = "";
  let err = "";
  const code = await run(argv, env, {
    out: (t) => { out += t; },
    err: (t) => { err += t; },
    bytes: () => {},
  });
  return { code, out, err };
}

async function connect(env = bobEnv): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await folioMcpServer(env).connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  open.push(client);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
  return { isError: res.isError, text: res.content.map((c) => c.text).join("\n") };
}

describe("collections CLI", () => {
  test("create, list, publish --collection, show, rename, share, move, remove, delete", async () => {
    const created = await cli(["collection", "create", "Release Notes", "--description", "All releases"]);
    expect(created.code).toBe(0);
    const colId = ID.exec(created.out)![0];
    expect(created.out).toContain("/c/" + colId);

    const listed = await cli(["collections", "--scope", "mine"]);
    expect(listed.code).toBe(0);
    expect(listed.out).toContain(colId);
    expect(listed.out).toContain("Release Notes");

    // Publish a page straight into the collection
    const p1 = join(work, "v1.html");
    writeFileSync(p1, "<title>v1 Notes</title><p>hello</p>");
    const pub1 = await cli(["publish", p1, "--collection", `${r.app}/c/${colId}`]);
    expect(pub1.code).toBe(0);
    const art1 = ID.exec(pub1.out)![0];

    // Create a typed doc straight into the collection
    const typed = await cli(["create", "docs", "--title", "Roadmap", "--collection", colId]);
    expect(typed.code).toBe(0);
    const art2 = ID.exec(typed.out)![0];

    // List inside collection
    const inCol = await cli(["list", "--collection", colId]);
    expect(inCol.code).toBe(0);
    expect(inCol.out).toContain(art1);
    expect(inCol.out).toContain(art2);

    // Share collection with alice -> alice sees collection and can read art1
    const shared = await cli(["collection", "share", colId, "--user", "alice", "--level", "view"]);
    expect(shared.code).toBe(0);
    expect(shared.out).toContain("user:alice\tview");

    const aliceCols = await cli(["collections", "--scope", "shared"], aliceEnv);
    expect(aliceCols.code).toBe(0);
    expect(aliceCols.out).toContain(colId);

    const aliceRead = await cli(["list", "--collection", colId], aliceEnv);
    expect(aliceRead.code).toBe(0);
    expect(aliceRead.out).toContain(art1);

    // Rename
    const renamed = await cli(["collection", "rename", colId, "Changelog"]);
    expect(renamed.code).toBe(0);
    expect(renamed.out).toContain("Changelog");

    // Show collection
    const shown = await cli(["collection", "show", colId]);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain("Changelog");
    expect(shown.out).toContain("grant:\tuser:alice\tview");
    expect(shown.out).toContain(art1);

    // Move art1 out via `move <id> none`, then back in via `collection add`
    const unfiled = await cli(["move", art1, "none"]);
    expect(unfiled.code).toBe(0);
    expect(unfiled.out).toContain(`unfiled ${art1}`);

    const readded = await cli(["collection", "add", colId, art1]);
    expect(readded.code).toBe(0);

    // Remove via `collection remove`
    const removed = await cli(["collection", "remove", art1]);
    expect(removed.code).toBe(0);

    // Delete collection unfiles art2
    const deleted = await cli(["collection", "delete", colId]);
    expect(deleted.code).toBe(0);
    expect(deleted.out).toContain("unfiled 1");
  });
});

describe("collections MCP tools", () => {
  test("manage_collection, publish with collection, collections, share_collection, move_artifact", async () => {
    const bob = await connect(bobEnv);
    const alice = await connect(aliceEnv);

    const made = await call(bob, "manage_collection", {
      action: "create",
      title: "MCP Folder",
      description: "Agent artifacts",
    });
    expect(made.isError).toBeUndefined();
    const colId = ID.exec(made.text)![0];

    const p = join(work, "mcp.html");
    writeFileSync(p, "<title>Agent Page</title><p>ok</p>");
    const pub = await call(bob, "publish", { file_path: p, collection: colId });
    expect(pub.isError).toBeUndefined();
    const artId = ID.exec(pub.text)![0];

    const listed = await call(bob, "list", { collection: colId });
    expect(listed.isError).toBeUndefined();
    expect(listed.text).toContain(artId);

    const share = await call(bob, "share_collection", { collection: colId, user: "alice", level: "comment" });
    expect(share.isError).toBeUndefined();
    expect(share.text).toContain("user:alice\tcomment");

    const aliceInspect = await call(alice, "collections", { collection: colId });
    expect(aliceInspect.isError).toBeUndefined();
    expect(aliceInspect.text).toContain("MCP Folder");
    expect(aliceInspect.text).toContain(artId);

    const upd = await call(bob, "manage_collection", { action: "update", collection: colId, title: "MCP Renamed" });
    expect(upd.isError).toBeUndefined();
    expect(upd.text).toContain("MCP Renamed");

    const unfile = await call(bob, "move_artifact", { url: artId, collection: null });
    expect(unfile.isError).toBeUndefined();
    expect(unfile.text).toContain(`unfiled ${artId}`);

    const del = await call(bob, "manage_collection", { action: "delete", collection: colId });
    expect(del.isError).toBeUndefined();
    expect(del.text).toContain(`deleted ${colId}`);
  });
});
