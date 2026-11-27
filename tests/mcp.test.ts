import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { run } from "../src/cli/folio";
import { folioMcpServer, MCP_SERVER_VERSION } from "../src/cli/mcp";
import { NOT_FOUND_MESSAGE } from "../src/http/errors";
import { createAgentToken } from "../src/domain/tokens";
import { cliEnv } from "./support/cli-env";
import { start, stop, type Running } from "./support/servers";

setDefaultTimeout(40_000);

const ID = /[0-9A-Za-z]{22}/;
// A 1x1 PNG.
const PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
const TOOLS = ["data", "delete", "export", "list", "pin", "publish", "read", "restore", "share", "unpin"];

let r: Running;
let token: string;
let work: string;
let config: string;
let env: Record<string, string>;
const open: Client[] = [];

beforeAll(async () => {
  r = await start();
  token = createAgentToken(r.srv.db, "mcp-test", "bob");
});
afterAll(() => stop(r));
beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "folio-mcp-"));
  config = join(work, "config");
  mkdirSync(config);
  env = cliEnv(config, { FOLIO_SERVER: r.app, FOLIO_TOKEN: token });
});
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
  await rm(work, { recursive: true, force: true });
});

async function connect(e: Record<string, string> = env): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await folioMcpServer(e).connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  open.push(client);
  return client;
}

type Result = { isError?: boolean; text: string };
async function call(client: Client, name: string, args: Record<string, unknown>): Promise<Result> {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
  return { isError: res.isError, text: res.content.map((c) => c.text).join("\n") };
}

const page = (name = "page.html", content = "<title>T</title><p>hello agent</p>"): string => {
  const path = join(work, name);
  writeFileSync(path, content);
  return path;
};

async function publishPng(client: Client): Promise<{ id: string; png: string }> {
  const png = join(work, "dot.png");
  writeFileSync(png, PNG);
  const res = await call(client, "publish", { file_path: page(), files: { "img/dot.png": png } });
  return { id: ID.exec(res.text)![0], png };
}

describe("the tools", () => {
  test("the server reports the package's version", async () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as { version: string };
    expect(MCP_SERVER_VERSION).toBe(pkg.version);
    expect((await connect()).getServerVersion()).toMatchObject({ name: "folio", version: pkg.version });
  });

  test("listTools returns exactly the ten tools", async () => {
    const tools = (await (await connect()).listTools()).tools.map((t) => t.name);
    expect(tools.sort()).toEqual(TOOLS);
  });

  test("publish makes a link, then version 2 of the same artifact; the CLI then updates the same id (RF1)", async () => {
    const client = await connect();
    const p = page();
    const first = await call(client, "publish", { file_path: p, title: "Hello" });
    expect(first.isError).toBeFalsy();
    const id = ID.exec(first.text)![0];
    expect(first.text).toMatch(/^published \S+ \(version 1\)$/);
    expect((await call(client, "publish", { file_path: p })).text).toMatch(/\(version 2\)$/);

    const lines: string[] = [];
    const code = await run(["publish", p], env, { out: (t) => lines.push(t), err: (t) => lines.push(t), bytes: () => {} });
    expect(code).toBe(0);
    expect(lines.join("")).toContain(id);
    expect((await call(client, "publish", { file_path: p })).text).toMatch(/\(version 4\)$/);
  });

  test("publish after a CLI publish updates that artifact too (RF1, the reverse)", async () => {
    const p = page();
    const lines: string[] = [];
    await run(["publish", p], env, { out: (t) => lines.push(t), err: () => {}, bytes: () => {} });
    const id = ID.exec(lines.join(""))![0];
    const res = await call(await connect(), "publish", { file_path: p });
    expect(res.text).toContain(id);
    expect(res.text).toContain("(version 2)");
  });

  test("publish sends capabilities: a page without db has no data, one published with it does", async () => {
    const client = await connect();
    const plain = ID.exec((await call(client, "publish", { file_path: page("plain.html") })).text)![0];
    expect((await call(client, "data", { url: plain, verb: "set", path: "tasks/t1", doc: { a: 1 } })).isError).toBe(true);
    const withDb = ID.exec((await call(client, "publish", { file_path: page("withdb.html", "<title>W</title>"), capabilities: { db: {} } })).text)![0];
    expect((await call(client, "data", { url: withDb, verb: "set", path: "tasks/t1", doc: { a: 1 } })).text).toBe("set tasks/t1");
  });

  test("a stale base is a conflict result, not an error, naming the saved folder and the live version", async () => {
    const client = await connect();
    const p = page();
    const first = await call(client, "publish", { file_path: p });
    const id = ID.exec(first.text)![0];
    await call(client, "publish", { file_path: p });
    const stale = await call(client, "publish", { file_path: p, url: id, base: 1 });
    expect(stale.isError).toBeFalsy();
    expect(stale.text).toContain(".folio-live");
    expect(stale.text).toContain("version 2");
    expect(existsSync(join(work, ".folio-live", id, "v2", "index.html"))).toBe(true);
  });

  test("read returns a text file; a binary file needs out, and out writes identical bytes (RF2)", async () => {
    const client = await connect();
    const { id, png } = await publishPng(client);
    expect((await call(client, "read", { url: id })).text).toContain("<title>T</title><p>hello agent</p>");
    expect((await call(client, "read", { url: `https://folio.example/a/${id}`, path: "index.html", version: 1 })).text).toContain("hello agent");

    const refused = await call(client, "read", { url: id, path: "img/dot.png" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("out");
    expect(refused.text).not.toContain("PNG");

    const out = join(work, "copy.png");
    const written = await call(client, "read", { url: id, path: "img/dot.png", out });
    expect(written.isError).toBeFalsy();
    expect(written.text).toContain(out);
    expect(Buffer.from(readFileSync(out)).equals(Buffer.from(readFileSync(png)))).toBe(true);
  });

  test("read with an out that exists is refused unless force (RF5)", async () => {
    const client = await connect();
    const { id } = await publishPng(client);
    const out = join(work, "exists.html");
    writeFileSync(out, "mine");
    const refused = await call(client, "read", { url: id, out });
    expect(refused.isError).toBe(true);
    expect(readFileSync(out, "utf8")).toBe("mine");
    expect((await call(client, "read", { url: id, out, force: true })).isError).toBeFalsy();
    expect(readFileSync(out, "utf8")).toContain("hello agent");
  });

  test("a text file over 1 MiB needs out", async () => {
    const client = await connect();
    const big = join(work, "big.txt");
    writeFileSync(big, "a".repeat(1024 * 1024 + 1));
    const id = ID.exec((await call(client, "publish", { file_path: page(), files: { "big.txt": big } })).text)![0];
    const res = await call(client, "read", { url: id, path: "big.txt" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("out");
  });

  test("list, pin, unpin, delete and restore", async () => {
    const client = await connect();
    const id = ID.exec((await call(client, "publish", { file_path: page("listed.html", "<title>Listed one</title><p>x</p>") })).text)![0];
    const listed = await call(client, "list", { q: "Listed one", limit: 5 });
    expect(listed.text).toContain(id);
    expect(listed.text).toContain("Listed one");
    expect(listed.text.split("\t")).toHaveLength(4);
    expect((await call(client, "list", { scope: "all", q: "Listed one" })).text).toContain(id);
    expect((await call(client, "list", { scope: "nonsense" })).isError).toBe(true); // the server judges the scope
    expect((await call(client, "pin", { url: id })).text).toBe(`pinned ${id}`);
    expect((await call(client, "list", { scope: "pinned" })).text).toContain(id);
    expect((await call(client, "unpin", { url: id })).text).toBe(`unpinned ${id}`);
    expect((await call(client, "delete", { url: id })).text).toBe(`trashed ${id}`);
    expect((await call(client, "restore", { url: id })).text).toBe(`restored ${id}`);
    const bad = await call(client, "pin", { url: "not an id" });
    expect(bad.isError).toBe(true);
  });

  test("export writes the file, and refuses an existing path without force (RF5)", async () => {
    const client = await connect();
    const id = ID.exec((await call(client, "publish", { file_path: page() })).text)![0];
    const out = join(work, "out.html");
    const done = await call(client, "export", { url: id, format: "html", out });
    expect(done.isError).toBeFalsy();
    expect(done.text).toContain(out);
    expect(readFileSync(out, "utf8")).toContain("hello agent");
    const again = await call(client, "export", { url: id, format: "html", out });
    expect(again.isError).toBe(true);
    expect(again.text).toContain("force");
    expect((await call(client, "export", { url: id, format: "html", out, force: true })).isError).toBeFalsy();
    const here = process.cwd();
    process.chdir(work);
    try {
      const relative = await call(client, "export", { url: id, format: "html", out: "rel.html" });
      expect(relative.text).toBe(join(realpathSync(work), "rel.html"));
    } finally {
      process.chdir(here);
    }
  });

  test("share returns the grants; a bad level or no principal is an error", async () => {
    const client = await connect();
    const id = ID.exec((await call(client, "publish", { file_path: page() })).text)![0];
    const shared = await call(client, "share", { url: id, user: "carol", level: "view" });
    expect(shared.text).toContain("user:carol\tview");
    expect((await call(client, "share", { url: id, user: "carol", level: "none" })).text).not.toContain("user:carol");
    expect((await call(client, "share", { url: id, user: "carol", level: "bogus" })).isError).toBe(true);
    expect((await call(client, "share", { url: id, level: "view" })).isError).toBe(true);
    expect((await call(client, "share", { url: id, user: "a", everyone: true, level: "view" })).isError).toBe(true);
  });

  test("data set, get and list round-trip", async () => {
    const client = await connect();
    const dbPage = page("db.html", "<title>D</title><p>db</p>");
    const id = ID.exec((await call(client, "publish", { file_path: dbPage, capabilities: { db: {} } })).text)![0];
    expect((await call(client, "data", { url: id, verb: "set", path: "tasks/t1", doc: { a: 1 } })).text).toBe("set tasks/t1");
    expect((await call(client, "data", { url: id, verb: "update", path: "tasks/t1", doc: JSON.stringify({ b: 2 }) })).text).toBe("updated tasks/t1");
    const got = await call(client, "data", { url: id, verb: "get", path: "tasks/t1" });
    expect(JSON.parse(got.text)).toEqual({ id: "t1", exists: true, data: { a: 1, b: 2 } });
    expect(JSON.parse((await call(client, "data", { url: id, verb: "list", path: "tasks", as_level: "view" })).text)).toBeDefined();
    expect((await call(client, "data", { url: id, verb: "get", path: "tasks/t1", doc: { a: 1 } })).isError).toBe(true);
    expect((await call(client, "data", { url: id, verb: "set", path: "tasks/t1" })).isError).toBe(true);
  });

  test("an API error is a tool error with the server's message", async () => {
    const client = await connect();
    const res = await call(client, "read", { url: "A".repeat(22) });
    expect(res.isError).toBe(true);
    expect(res.text).toBe(`not_found: ${NOT_FOUND_MESSAGE}`); // the server's code and message
    expect(res.text).not.toContain(token);
  });

  test("with no token the server still starts and lists tools; each call fails naming the missing token (RF4)", async () => {
    const client = await connect(cliEnv(config));
    expect((await client.listTools()).tools).toHaveLength(10);
    const res = await call(client, "list", {});
    expect(res.isError).toBe(true);
    expect(res.text).toContain("no token");
  });

  test("a bad config file is a tool error too", async () => {
    writeFileSync(join(config, "cli.json"), "{nope");
    const client = await connect(cliEnv(config));
    const res = await call(client, "list", {});
    expect(res.isError).toBe(true);
    expect(res.text).toContain("not valid JSON");
  });
});

describe("folio mcp over stdio", () => {
  const FOLIO = join(import.meta.dir, "..", "src", "cli", "folio.ts");

  test("lists the tools, and stdout holds nothing but protocol frames (RF3)", async () => {
    const transport = new StdioClientTransport({ command: process.execPath, args: [FOLIO, "mcp"], env, stderr: "pipe" });
    const stray: Error[] = [];
    const client = new Client({ name: "test", version: "0" });
    client.onerror = (err) => stray.push(err);
    await client.connect(transport);
    open.push(client);
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(TOOLS);
    expect((await call(client, "list", {})).isError).toBeFalsy();
    expect(stray).toEqual([]); // a non-JSON line on stdout is a parse error here
  });

  test("raw stdout is JSON-RPC lines only, and the process exits at end of input", async () => {
    const proc = Bun.spawn([process.execPath, FOLIO, "mcp"], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
    const frames = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "0" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
    ];
    proc.stdin.write(frames.map((f) => JSON.stringify(f)).join("\n") + "\n");
    await Bun.sleep(1500);
    proc.stdin.end();
    expect(await proc.exited).toBe(0);
    const lines = (await new Response(proc.stdout).text()).split("\n").filter((l) => l !== "");
    expect(lines.length).toBeGreaterThanOrEqual(2);
    for (const line of lines) expect(JSON.parse(line)).toMatchObject({ jsonrpc: "2.0" });
  });
});
