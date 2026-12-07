import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { createAgentToken } from "../src/domain/tokens";
import { run } from "../src/cli/folio";
import { closeRenderer } from "../src/export/render";
import { cliEnv } from "./support/cli-env";
import { start, stop, type Running } from "./support/servers";

setDefaultTimeout(40_000); // a browser launch for the pdf export

const PUBLIC_APP = "http://folio.test:8796";
const ID = /^[0-9A-Za-z]{22}$/;
// A 1x1 PNG.
const PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));

let r: Running;
let token: string;
let work: string; // config dir and pages for one test
let config: string;

beforeAll(async () => {
  r = await start({ FOLIO_PUBLIC_APP_ORIGIN: PUBLIC_APP });
  token = createAgentToken(r.srv.db, "cli-test", "bob");
});
afterAll(async () => {
  await closeRenderer();
  await stop(r);
});
beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "folio-cli-"));
  config = join(work, "config");
  mkdirSync(config);
  writeFileSync(join(config, "cli.json"), JSON.stringify({ server: r.app, token }));
});

afterEach(() => rm(work, { recursive: true, force: true }));

type Result = { code: number; out: string; err: string };

// `stdin` is what the command may read from standard input (it has none otherwise); `timeout` ends a command that does not.
async function folio(args: string[], env: Record<string, string> = {}, opts: { stdin?: string; timeout?: number } = {}): Promise<Result> {
  const proc = Bun.spawn(["bun", join(import.meta.dir, "../src/cli/folio.ts"), ...args], {
    cwd: work, stdout: "pipe", stderr: "pipe", env: cliEnv(config, env),
    stdin: opts.stdin === undefined ? "ignore" : new Blob([opts.stdin]), timeout: opts.timeout,
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out, err };
}

const write = (name: string, content: string | Uint8Array): string => {
  const path = join(work, name);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  return path;
};
const state = (): Record<string, { id: string; version: number }> => JSON.parse(readFileSync(join(config, "published.json"), "utf8"));
const idOf = (link: string): string => link.trim().split("/a/")[1]!;
const api = (path: string, init: RequestInit = {}, headers: Record<string, string> = { Authorization: `Bearer ${token}` }) =>
  fetch(r.app + path, { ...init, headers: { ...headers, ...(init.headers as Record<string, string>) } });
const count = async (): Promise<number> => ((await (await api("/api/artifacts?limit=200")).json()) as any).items.length;
const artifact = async (id: string, headers?: Record<string, string>) => (await (await api(`/api/artifacts/${id}`, {}, headers)).json()) as any;

describe("publish", () => {
  test("publish prints the link", async () => {
    const page = write("page.html", "<title>Hello</title><p>hi</p>");
    const res = await folio(["publish", page]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(res.out).toMatch(new RegExp(`^${PUBLIC_APP}/a/[0-9A-Za-z]{22}\\n$`));
    const id = idOf(res.out);
    expect(state()[realpathSync(page)]).toEqual({ id, version: 1 });
    expect(statSync(join(config, "published.json")).mode & 0o777).toBe(0o600);
    expect((await artifact(id)).artifact.title).toBe("Hello");
  });

  test("republish same path updates same id", async () => {
    const page = write("page.html", "<title>One</title>");
    const first = await folio(["publish", page, "--file", "notes/a.txt=" + write("a.txt", "A")]);
    write("page.html", "<title>Two</title>");
    const second = await folio(["publish", page, "--label", "second"]);
    expect(second.err).toBe("");
    expect(second.out).toBe(first.out);
    const id = idOf(first.out);
    expect(state()[realpathSync(page)]).toEqual({ id, version: 2 });
    const shown = await artifact(id);
    expect(shown.artifact.title).toBe("Two");
    expect(shown.versions.map((v: any) => [v.n, v.label])).toEqual([[2, "second"], [1, null]]);
    // The file from the first publish carried over.
    expect(await (await api(`/api/artifacts/${id}/files/notes/a.txt`)).text()).toBe("A");
  });

  test("conflict exits 3 and saves live", async () => {
    const page = write("page.html", "<title>Mine</title>");
    const id = idOf((await folio(["publish", page, "--file", "d/x.txt=" + write("x.txt", "X1")])).out);
    // Someone else publishes version 2.
    const form = new FormData();
    form.set("base_version", "1");
    form.set("page", "<title>Theirs</title>");
    form.set("file:d/x.txt", new File(["X2"], "x"));
    expect((await api(`/api/artifacts/${id}/versions`, { method: "POST", body: form })).status).toBe(200);

    const res = await folio(["publish", page]);
    expect(res.code).toBe(3);
    expect(res.out).toBe("");
    const live = join(work, ".folio-live", id, "v2");
    expect(res.err).toContain(live);
    expect(res.err).toContain("--base 2");
    expect(res.err.endsWith("\n")).toBe(true);
    expect(readFileSync(join(live, "index.html"), "utf8")).toContain("<title>Theirs</title>");
    expect(readFileSync(join(live, "d/x.txt"), "utf8")).toBe("X2");
    expect(state()[realpathSync(page)]).toEqual({ id, version: 1 }); // nothing was recorded

    const forced = await folio(["publish", page, "--base", "2"]);
    expect(forced.code).toBe(0);
    expect(state()[realpathSync(page)]).toEqual({ id, version: 3 });
  });

  test("--url for an artifact this page never published saves live and does not publish", async () => {
    const other = write("other.html", "<title>Other</title>");
    const id = idOf((await folio(["publish", other])).out);
    const page = write("page.html", "<title>Mine</title>");
    for (const url of [id, `${PUBLIC_APP}/a/${id}`]) {
      const res = await folio(["publish", page, "--url", url]);
      expect(res.code).toBe(3);
      expect(res.err).toContain(join(work, ".folio-live", id, "v1"));
      expect(res.err).toContain("--base 1");
      expect((await artifact(id)).artifact.currentVersion).toBe(1);
    }
    expect(state()[realpathSync(page)]).toBeUndefined();
    const res = await folio(["publish", page, "--url", id, "--base", "1"]);
    expect(res.code).toBe(0);
    expect(res.out).toBe(`${PUBLIC_APP}/a/${id}\n`);
    expect(state()[realpathSync(page)]).toEqual({ id, version: 2 });
  });

  test("republishing an artifact that was trashed says so", async () => {
    const page = write("page.html", "<p>x</p>");
    const id = idOf((await folio(["publish", page])).out);
    await folio(["delete", id]);
    const res = await folio(["publish", page]);
    expect(res.code).toBe(1);
    expect(res.err).toBe(`folio: not_found: artifact ${id} is gone or in the trash (folio restore ${id}, or publish with a new path)\n`);
    await folio(["restore", id]);
    expect((await folio(["publish", page])).code).toBe(0);
  });

  test("a bad --url or --base is a usage error", async () => {
    const page = write("page.html", "<p>x</p>");
    const before = await count();
    for (const args of [["--url", "https://x.example/b/abc"], ["--url", "short"], ["--url", "ftp://x/a/" + "a".repeat(22)], ["--base", "0"], ["--base", "2"]]) {
      const res = await folio(["publish", page, ...args]);
      expect([args, res.code]).toEqual([args, 2]);
    }
    expect(await count()).toBe(before);
  });

  test("--file splits on the first =; a missing local file is exit 2 before any request", async () => {
    const page = write("page.html", "<p>x</p>");
    const before = await count();
    const missing = await folio(["publish", page, "--file", "a.txt=" + join(work, "nope.txt")]);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain("nope.txt");
    for (const bad of ["a.txt", "=x", "a.txt=", "../a.txt=" + write("k.txt", "k")]) {
      expect([bad, (await folio(["publish", page, "--file", bad])).code]).toEqual([bad, 2]);
    }
    expect(await count()).toBe(before);

    const id = idOf((await folio(["publish", page, "--file", "data/a.txt=" + write("c=d.txt", "eq")])).out);
    expect(await (await api(`/api/artifacts/${id}/files/data/a.txt`)).text()).toBe("eq");
  });

  test("--capabilities is sent; metadata flags are applied", async () => {
    const page = write("page.html", "<p>x</p>");
    const id = idOf((await folio(["publish", page, "--title", "T", "--description", "D", "--icon", "chart", "--capabilities", '{"db":{}}'])).out);
    const shown = await artifact(id);
    expect([shown.artifact.title, shown.artifact.description, shown.artifact.icon]).toEqual(["T", "D", "chart"]);
    expect((await folio(["publish", page, "--capabilities", "[1]"])).code).toBe(2);
  });
});

describe("config", () => {
  test("a missing token exits 1 naming folio-admin token create", async () => {
    await rm(join(config, "cli.json"));
    const res = await folio(["list"], { FOLIO_SERVER: r.app, FOLIO_TOKEN: "" });
    expect(res.code).toBe(1);
    expect(res.err).toContain("folio-admin token create");
  });

  test("environment overrides the file, and the token is never printed", async () => {
    const bad = "folio_" + "z".repeat(40);
    const res = await folio(["list"], { FOLIO_TOKEN: bad });
    expect(res.code).toBe(1);
    expect(res.err).toMatch(/^folio: unauthorized: /);
    expect(res.out + res.err).not.toContain(bad);
    const dead = await folio(["list"], { FOLIO_SERVER: "http://127.0.0.1:1" });
    expect(dead.code).toBe(1);
    expect(dead.err).toMatch(/^folio: unreachable: /);
    expect(dead.out + dead.err).not.toContain(token);
  });

  test("usage errors need no config", async () => {
    await rm(join(config, "cli.json"));
    expect((await folio(["frobnicate"])).code).toBe(2);
    expect((await folio([])).code).toBe(2);
    expect((await folio(["read"])).code).toBe(2);
    expect((await folio(["--help"])).code).toBe(0);
  });
});

describe("the other commands", () => {
  test("list prints id, updated, title, link; --json prints the API's JSON", async () => {
    const id = idOf((await folio(["publish", write("p.html", "<title>Tab\tbed</title>"), "--title", "Tab\tbed"])).out);
    const text = await folio(["list", "--q", "Tab"]);
    const fields = text.out.trimEnd().split("\n").map((l) => l.split("\t"));
    expect(fields).toHaveLength(1);
    expect(fields[0]![0]).toBe(id);
    expect(fields[0]![1]).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect([fields[0]![2], fields[0]![3]]).toEqual(["Tab bed", `${PUBLIC_APP}/a/${id}`]);
    const json = JSON.parse((await folio(["list", "--json", "--q", "Tab"])).out);
    expect(json.items[0].id).toBe(id);
    expect((await folio(["list", "--scope", "nonsense"])).code).toBe(1);
  });

  test("read writes index.html, a named file or an old version", async () => {
    const page = write("p.html", "<title>One</title>");
    const id = idOf((await folio(["publish", page, "--file", "s.css=" + write("s.css", "p{}")])).out);
    write("p.html", "<title>Two</title>");
    await folio(["publish", page]);
    expect((await folio(["read", id])).out).toContain("<title>Two</title>");
    expect((await folio(["read", id, "--version", "1"])).out).toContain("<title>One</title>");
    const out = join(work, "got.css");
    expect((await folio(["read", id, "--path", "s.css", "-o", out])).code).toBe(0);
    expect(readFileSync(out, "utf8")).toBe("p{}");
    expect((await folio(["read", id, "--path", "nope"])).err).toMatch(/^folio: not_found: /);
  });

  test("delete, restore, pin, unpin", async () => {
    const id = idOf((await folio(["publish", write("p.html", "<p>x</p>")])).out);
    expect((await folio(["pin", id])).out).toBe(`pinned ${id}\n`);
    expect((await artifact(id)).pinned).toBe(true);
    expect((await folio(["unpin", id])).code).toBe(0);
    expect((await artifact(id)).pinned).toBe(false);
    expect((await folio(["delete", id])).code).toBe(0);
    expect((await api(`/api/artifacts/${id}`)).status).toBe(404);
    expect((await folio(["restore", id])).code).toBe(0);
    expect((await api(`/api/artifacts/${id}`)).status).toBe(200);
  });

  test("asset prints blob url", async () => {
    const id = idOf((await folio(["publish", write("p.html", "<p>x</p>")])).out);
    const res = await folio(["asset", id, write("pic.png", PNG), write("notes.txt", "hello")]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    const urls = res.out.trimEnd().split("\n");
    expect(urls).toHaveLength(2);
    for (const url of urls) expect(url.startsWith(`${r.content}/_blob/`)).toBe(true);
    const listed = ((await (await api(`/api/artifacts/${id}/assets`)).json()) as any).assets;
    expect(listed.map((a: any) => [a.filename, a.contentType]).sort()).toEqual([["notes.txt", "text/plain"], ["pic.png", "image/png"]]);
    // A missing file stops everything before any upload.
    expect((await folio(["asset", id, write("again.png", PNG), join(work, "missing.png")])).code).toBe(2);
    expect(((await (await api(`/api/artifacts/${id}/assets`)).json()) as any).assets).toHaveLength(2);
  });

  test("export writes pdf", async () => {
    const id = idOf((await folio(["publish", write("p.html", "<title>Report</title><h1>Report</h1>")])).out);
    const res = await folio(["export", id, "--format", "pdf"]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    const path = join(work, res.out.trim());
    expect(res.out.trim()).toBe("report-v1.pdf");
    expect(readFileSync(path).subarray(0, 4).toString()).toBe("%PDF");
    // An existing file is not overwritten unless asked.
    const again = await folio(["export", id, "--format", "md"]);
    expect(again.code).toBe(0);
    const md = join(work, again.out.trim());
    writeFileSync(md, "keep me");
    const refused = await folio(["export", id, "--format", "md"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("--force");
    expect(readFileSync(md, "utf8")).toBe("keep me");
    expect((await folio(["export", id, "--format", "md", "--force"])).code).toBe(0);
    expect(readFileSync(md, "utf8")).not.toBe("keep me");
    const named = join(work, "out.zip");
    expect((await folio(["export", id, "--format", "zip", "-o", named])).out).toBe(named + "\n");
    expect(existsSync(named)).toBe(true);
    expect((await folio(["export", id])).code).toBe(2);
    expect((await folio(["export", id, "--format", "docx"])).err).toMatch(/^folio: bad_request: /);
  });

  test("markdown with media asked for as x.md is written as x.zip, and says so", async () => {
    const page = write("page.html", '<title>Pictured</title><img src="pic.png" alt="pic">');
    const id = idOf((await folio(["publish", page, "--file", "pic.png=" + write("pic.png", PNG)])).out);
    const asked = join(work, "notes.md");
    const res = await folio(["export", id, "--format", "md", "-o", asked]);
    expect(res.code).toBe(0);
    const zip = join(work, "notes.zip");
    expect(res.out).toBe(zip + "\n");
    expect(res.err).toContain("zip");
    expect(res.err).toContain(zip);
    expect(existsSync(asked)).toBe(false);
    expect(Object.keys(unzipSync(new Uint8Array(await Bun.file(zip).arrayBuffer())))).toContain("index.md");
    const again = await folio(["export", id, "--format", "md", "-o", asked]);
    expect(again.code).toBe(1); // the zip is not overwritten without --force
    expect(again.err).toContain("already exists");
  });

  test("import brings an exported zip back as a new artifact", async () => {
    const id = idOf((await folio(["publish", write("p.html", "<title>Round</title>"), "--file", "a.txt=" + write("a.txt", "A")])).out);
    const zip = join(work, "bundle.zip");
    await folio(["export", id, "--format", "zip", "-o", zip]);
    const res = await folio(["import", zip]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    const imported = idOf(res.out);
    expect(imported).not.toBe(id);
    expect((await folio(["read", imported, "--path", "a.txt"])).out).toBe("A");
    expect((await folio(["import", join(work, "no.zip")])).code).toBe(2);
  });

  test("share then alice sees it", async () => {
    const id = idOf((await folio(["publish", write("p.html", "<title>Shared</title>")])).out);
    const alice = { "Folio-Gateway-Key": "gw-key", "Remote-User": "alice", "Remote-Groups": "team" };
    expect((await api(`/api/artifacts/${id}`, {}, alice)).status).toBe(404);

    expect((await folio(["share", id, "--user", "alice", "--level", "view"])).out).toBe("user:alice\tview\n");
    expect((await api(`/api/artifacts/${id}`, {}, alice)).status).toBe(200);

    // A second grant keeps the first.
    const second = await folio(["share", id, "--group", "team", "--level", "comment"]);
    expect(second.out).toBe("group:team\tcomment\nuser:alice\tview\n");
    // Changing one principal changes only it.
    expect((await folio(["share", id, "--user", "alice", "--level", "admin"])).out).toBe("group:team\tcomment\nuser:alice\tadmin\n");
    // none removes it; the other stays.
    expect((await folio(["share", id, "--user", "alice", "--level", "none"])).out).toBe("group:team\tcomment\n");
    expect((await folio(["share", id, "--group", "team", "--level", "none"])).out).toBe("");
    expect((await api(`/api/artifacts/${id}`, {}, alice)).status).toBe(404);

    expect((await folio(["share", id, "--everyone", "--level", "view"])).out).toBe("everyone\tview\n");
    expect((await folio(["share", id, "--level", "view"])).code).toBe(2);
    expect((await folio(["share", id, "--user", "a", "--everyone", "--level", "view"])).code).toBe(2);
    expect((await folio(["share", id, "--user", "a", "--level", "owner"])).code).toBe(2);
  });
});

describe("data", () => {
  const GATEWAY_BOB = { "Folio-Gateway-Key": "gw-key", "Remote-User": "bob" };
  const publishDb = async (capabilities: unknown): Promise<string> => {
    const res = await folio(["publish", write("db.html", "<title>Db</title>"), "--capabilities", JSON.stringify(capabilities)]);
    expect(res.code).toBe(0);
    return idOf(res.out);
  };
  // What a page's call gets, relayed by the viewer shell for the gateway user.
  const pageCall = async (id: string, method: string, arg: unknown) => {
    const res = await api(`/api/artifacts/${id}/runtime`, {
      method: "POST", body: JSON.stringify({ v: (await artifact(id)).artifact.currentVersion, cap: "db", method, args: [arg] }),
      headers: { "Content-Type": "application/json" },
    }, GATEWAY_BOB);
    expect(res.status).toBe(200);
    return ((await res.json()) as { value: unknown }).value;
  };

  test("agent seeds, page reads", async () => {
    const id = await publishDb({ db: {} });
    const seeded = await folio(["data", id, "set", "tasks/t1", '{"done":false}']);
    expect(seeded).toEqual({ code: 0, out: "set tasks/t1\n", err: "" });
    expect(await pageCall(id, "get", { path: "tasks/t1" })).toEqual({ id: "t1", exists: true, data: { done: false } });
    const got = await folio(["data", id, "get", "tasks/t1"]);
    expect(got.code).toBe(0);
    expect(JSON.parse(got.out)).toEqual({ id: "t1", exists: true, data: { done: false } });
  });

  test("update, list and delete follow the current version's rules", async () => {
    const id = await publishDb({ db: {} });
    expect((await folio(["data", id, "set", "tasks/t1", '{"done":false,"n":1}'])).code).toBe(0);
    expect(await folio(["data", id, "update", "tasks/t1", '{"done":true}'])).toEqual({ code: 0, out: "updated tasks/t1\n", err: "" });
    expect(JSON.parse((await folio(["data", id, "list", "tasks"])).out)).toEqual([{ id: "t1", data: { done: true, n: 1 } }]);
    expect(await folio(["data", id, "delete", "tasks/t1"])).toEqual({ code: 0, out: "deleted tasks/t1\n", err: "" });
    expect(JSON.parse((await folio(["data", id, "list", "tasks"])).out)).toEqual([]);
    const missing = await folio(["data", id, "update", "tasks/t1", "{}"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toMatch(/^folio: invalid_argument: /);
  });

  test("as-level hides", async () => {
    const id = await publishDb({ db: { rules: [{ path: "data/staff-only", read: "admin" }] } });
    expect((await folio(["data", id, "set", "data/staff-only/memos/m1", '{"a":1}'])).code).toBe(0);
    expect(JSON.parse((await folio(["data", id, "list", "data/staff-only/memos"])).out)).toEqual([{ id: "m1", data: { a: 1 } }]);
    const hidden = await folio(["data", id, "list", "data/staff-only/memos", "--as-level", "interact"]);
    expect(hidden.code).toBe(0);
    expect(JSON.parse(hidden.out)).toEqual([]);
    expect(JSON.parse((await folio(["data", id, "get", "data/staff-only/memos/m1", "--as-level", "interact"])).out)).toEqual({ id: "m1", exists: false });
  });

  test("data usage errors never reach the server", async () => {
    const id = "A".repeat(22);
    for (const args of [
      [id], [id, "get"], [id, "nope", "tasks/t1"], [id, "get", "tasks"], [id, "list", "tasks/t1"], [id, "get", "tasks/t1", "{}"],
      [id, "set", "tasks/t1"], [id, "set", "tasks/t1", "not json"], [id, "set", "tasks/t1", "[1]"], [id, "set", "tasks/a b", "{}"],
      [id, "get", "tasks/t1", "--as-level", "owner"], [id, "get", "tasks/t1", "--as-level", "comment"], ["nope", "get", "tasks/t1"],
    ]) {
      const res = await folio(["data", ...args], { FOLIO_SERVER: "http://127.0.0.1:9", FOLIO_TOKEN: "x" });
      expect([args, res.code]).toEqual([args, 2]);
      expect(res.err).toContain("folio: usage:");
      expect(res.err).not.toContain("unknown command");
    }
  });
});

describe("comments", () => {
  // A person of their own for each test, so what waits for an agent is only what the test made.
  let people = 0;
  const as = (): Record<string, string> => ({ FOLIO_SERVER: r.app, FOLIO_TOKEN: createAgentToken(r.srv.db, `commenter-${++people}`, `commenter${people}`) });
  const publishAs = async (who: Record<string, string>, title: string): Promise<string> =>
    idOf((await folio(["publish", write(`${title}.html`, `<title>${title}</title><p>hello agent</p>`)], who)).out);
  const thread = async (who: Record<string, string>, id: string, n: number): Promise<any> =>
    ((await (await api(`/api/artifacts/${id}/comments/${n}`, {}, { Authorization: `Bearer ${who.FOLIO_TOKEN}` })).json()) as any).thread;

  test("add prints the thread's line, and the list shows it", async () => {
    const who = as();
    const id = await publishAs(who, "Notes");
    const added = await folio(["comments", id, "add", "hello there"], who);
    expect([added.code, added.err]).toEqual([0, ""]);
    expect(added.out).toMatch(/^#1\topen\tthe whole page\tv1\t1 comment\t[^\t\n]+: hello there\n$/);
    expect(added.out).toContain(`\tcommenter-${people} (agent of commenter${people}): hello there`); // the agent, and the person it acts for
    const listed = await folio(["comments", id], who);
    expect([listed.code, listed.err, listed.out]).toEqual([0, "", added.out]);
    expect((await thread(who, id, 1)).comments[0].author.kind).toBe("agent");
  });

  test("add sends the live version, read just before", async () => {
    const who = as();
    const id = await publishAs(who, "Twice");
    await folio(["publish", write("Twice.html", "<title>Twice</title><p>v2</p>")], who);
    expect((await folio(["comments", id, "add", "on two"], who)).out).toContain("\tv2\t");
  });

  test("--quote stores an anchor of that quote alone; the list names the spot by it", async () => {
    const who = as();
    const id = await publishAs(who, "Quoted");
    const added = await folio(["comments", id, "add", "is this so?", "--quote", "hello agent"], who);
    expect(added.out).toMatch(/^#1\topen\t"hello agent"\tv1\t1 comment\t/);
    expect((await thread(who, id, 1)).anchor).toEqual({ file: "index.html", quote: { exact: "hello agent", prefix: "", suffix: "" }, label: "hello agent" });
  });

  test("--for-agent leaves the thread waiting for an agent", async () => {
    const who = as();
    const id = await publishAs(who, "Waits");
    const added = await folio(["comments", id, "add", "your turn", "--for-agent"], who);
    expect(added.out).toMatch(/\t1 comment\twaiting for an agent\t/);
    expect((await thread(who, id, 1)).waiting).toBe(true);
    expect((await folio(["comments", id, "--waiting"], who)).out).toBe(added.out);
  });

  test("reply, resolve and reopen change the thread, and --all, --resolved and the default list it by its state", async () => {
    const who = as();
    const id = await publishAs(who, "States");
    await folio(["comments", id, "add", "first"], who);
    expect((await folio(["comments", id, "reply", "1", "second"], who)).out).toMatch(/^#1\topen\tthe whole page\tv1\t2 comments\t.+: first\n$/);
    expect((await folio(["comments", id, "resolve", "1"], who)).out).toMatch(/^#1\tresolved\t/);
    expect((await folio(["comments", id], who)).out).toBe("");
    expect((await folio(["comments", id, "--resolved"], who)).out).toMatch(/^#1\tresolved\t/);
    expect((await folio(["comments", id, "--all"], who)).out).toMatch(/^#1\tresolved\t/);
    expect((await folio(["comments", id, "reopen", "1"], who)).out).toMatch(/^#1\topen\t/);
    expect((await folio(["comments", id], who)).out).toMatch(/^#1\topen\t/);
    expect((await folio(["comments", id, "--resolved"], who)).out).toBe("");
  });

  test("read prints the thread's line, then each comment in order with its whole text", async () => {
    const who = as();
    const id = await publishAs(who, "Read");
    await folio(["comments", id, "add", "line one\nline two"], who);
    await folio(["comments", id, "reply", "1", "an answer"], who);
    const read = await folio(["comments", id, "read", "1"], who);
    const lines = read.out.split("\n");
    expect(lines[0]).toMatch(/^#1\topen\tthe whole page\tv1\t2 comments\t.+: line one line two$/);
    expect(lines.slice(1)).toEqual([expect.stringMatching(/^[^:]+: line one$/), "\tline two", expect.stringMatching(/^[^:]+: an answer$/), ""]);
  });

  test("--waiting across two artifacts: a line naming each, then its waiting threads", async () => {
    const who = as();
    const [one, two] = [await publishAs(who, "First one"), await publishAs(who, "Second one")];
    await folio(["comments", one, "add", "not waiting"], who);
    await folio(["comments", one, "add", "waits a", "--for-agent"], who);
    await folio(["comments", two, "add", "waits b", "--for-agent"], who);
    const waiting = await folio(["comments", "--waiting"], who);
    expect(waiting.err).toBe("");
    const lines = waiting.out.trimEnd().split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]!.split("\t")).toEqual([one, "First one", `${PUBLIC_APP}/a/${one}`]);
    expect(lines[1]).toMatch(/^#2\topen\tthe whole page\tv1\t1 comment\twaiting for an agent\t.+: waits a$/);
    expect(lines[2]!.split("\t")).toEqual([two, "Second one", `${PUBLIC_APP}/a/${two}`]);
    expect(lines[3]).toMatch(/^#1\t.+waiting for an agent\t.+: waits b$/);
  });

  test("--waiting --wait prints what waits and exits; with nothing waiting it asks on and is ended here", async () => {
    const who = as();
    const id = await publishAs(who, "Soon");
    await folio(["comments", id, "add", "already waiting", "--for-agent"], who);
    const done = await folio(["comments", "--waiting", "--wait"], who, { timeout: 20_000 });
    expect([done.code, done.err]).toEqual([0, ""]);
    expect(done.out.split("\n")[1]).toMatch(/waiting for an agent\t.+: already waiting$/);

    const idle = as();
    const ended = await folio(["comments", "--waiting", "--wait"], idle, { timeout: 1500 }); // nothing waits: it keeps asking until the timeout ends it
    expect([ended.out, ended.code === 0]).toEqual(["", false]);
  });

  test("a text of - is read from standard input, less its one trailing newline", async () => {
    const who = as();
    const id = await publishAs(who, "Piped");
    expect((await folio(["comments", id, "add", "-"], who, { stdin: "from a pipe\n" })).code).toBe(0);
    expect((await thread(who, id, 1)).comments[0].text).toBe("from a pipe");
    await folio(["comments", id, "add", "-"], who, { stdin: "two newlines\n\n" });
    expect((await thread(who, id, 2)).comments[0].text).toBe("two newlines\n");
    await folio(["comments", id, "add", "-"], who, { stdin: "windows\r\n" });
    expect((await thread(who, id, 3)).comments[0].text).toBe("windows");
    await folio(["comments", id, "add", "-"], who, { stdin: "no newline" });
    expect((await thread(who, id, 4)).comments[0].text).toBe("no newline");
    expect((await folio(["comments", id, "reply", "1", "-"], who, { stdin: "reply from a pipe\n" })).code).toBe(0);
    expect((await thread(who, id, 1)).comments[1].text).toBe("reply from a pipe");
  });

  test("the server's refusals reach the person as they are, exit 1", async () => {
    const who = as();
    const id = await publishAs(who, "Refused");
    const empty = await folio(["comments", id, "add", "   "], who);
    expect([empty.code, empty.err]).toEqual([1, expect.stringMatching(/^folio: invalid: .*empty/)]);
    const missing = await folio(["comments", id, "read", "7"], who);
    expect([missing.code, missing.err]).toEqual([1, expect.stringMatching(/^folio: not_found: /)]);
    const nobody = await folio(["comments", "A".repeat(22)], who);
    expect(nobody.code).toBe(1);
  });

  test("usage errors exit 2 before the config is read", async () => {
    const id = "A".repeat(22);
    for (const args of [
      [], ["--wait"], ["--all"], ["--waiting", "--all"], ["--waiting", "--quote", "x"], ["nope"], [id, "--all", "--resolved"], [id, "--wait"], [id, "--waiting", "--wait"],
      [id, "--quote", "x"], [id, "frobnicate"], [id, "frobnicate", "1"], [id, "read"], [id, "read", "x"], [id, "read", "0"], [id, "read", "1", "2"], [id, "read", "1", "--quote", "x"],
      [id, "add"], [id, "add", "a", "b"], [id, "add", "a", "--all"], [id, "reply"], [id, "reply", "1"], [id, "reply", "x", "t"], [id, "reply", "1", "t", "--for-agent"],
      [id, "reply", "1", "t", "u"], [id, "resolve"], [id, "resolve", "1", "2"], [id, "reopen", "-1"], [id, "reopen", "1", "--wait"], ["nope", "read", "1"],
    ]) {
      const res = await folio(["comments", ...args], { FOLIO_SERVER: "http://127.0.0.1:9", FOLIO_TOKEN: "x" });
      expect([args, res.code]).toEqual([args, 2]);
      expect(res.err).toContain("folio: usage:");
      expect(res.err).not.toContain("unknown command");
    }
    await rm(join(config, "cli.json"));
    expect((await folio(["comments", id, "read"])).code).toBe(2); // no config at all, still a usage error
  });

  test("a reply of - with no standard input is a usage error, before the config is read", async () => {
    await rm(join(config, "cli.json"));
    const err: string[] = [];
    const io = { out: () => {}, err: (text: string) => void err.push(text), bytes: () => {} }; // no stdin
    for (const args of [["add", "-"], ["reply", "1", "-"]]) {
      err.length = 0;
      const code = await run(["comments", "A".repeat(22), ...args], { FOLIO_CONFIG: config }, io);
      expect([args, code, err.join("")]).toEqual([args, 2, expect.stringContaining("folio: usage: there is no standard input to read here")]);
    }
  });

  test("an unknown comments command is named before any flag it was given", async () => {
    for (const args of [["frobnicate", "--quote", "x"], ["frobnicate", "1", "--all"]]) {
      const res = await folio(["comments", "A".repeat(22), ...args], { FOLIO_SERVER: "http://127.0.0.1:9", FOLIO_TOKEN: "x" });
      expect([args, res.code, res.err]).toEqual([args, 2, expect.stringContaining("folio: usage: unknown comments command: frobnicate")]);
    }
  });

  test("--help lists the comments commands", async () => {
    const help = (await folio(["--help"])).out;
    for (const form of ["folio comments <id> [--all", "folio comments --waiting [--wait]", "read|resolve|reopen <n>", "add <text> [--quote text] [--for-agent]", "reply <n> <text>"]) {
      expect(help).toContain(form);
    }
  });
});

describe("a server that sends unsafe names", () => {
  const evilId = "E".repeat(22);
  let stub: ReturnType<typeof Bun.serve>;
  let conflict: Record<string, unknown>;
  beforeEach(() => {
    conflict = { live: 2, manifest: { "../escaped.txt": { sha: "x", size: 1, type: "text/plain" } } };
  });
  beforeAll(() => {
    stub = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch: (req) => {
        if (req.method === "GET") return new Response("data", { headers: { "Content-Disposition": 'attachment; filename="../../escaped.pdf"' } });
        return Response.json({ error: { code: "conflict", message: "stale", ...conflict } }, { status: 409 });
      },
    });
  });
  afterAll(() => void stub.stop(true));
  const env = () => ({ FOLIO_SERVER: `http://127.0.0.1:${stub.port}` });

  test("export reduces a path in Content-Disposition to its basename", async () => {
    const res = await folio(["export", evilId, "--format", "pdf"], env());
    expect(res.out).toBe("escaped.pdf\n");
    expect(existsSync(join(work, "escaped.pdf"))).toBe(true);
    expect(existsSync(join(work, "..", "escaped.pdf"))).toBe(false);
  });

  test("a manifest path that climbs out of the live directory is refused", async () => {
    const page = write("page.html", "<p>x</p>");
    const res = await folio(["publish", page, "--url", evilId, "--base", "1"], env());
    expect(res.code).toBe(1);
    expect(res.err).toContain("unsafe path");
    expect(existsSync(join(work, ".folio-live", evilId, "escaped.txt"))).toBe(false);
    expect(existsSync(join(work, ".folio-live", "escaped.txt"))).toBe(false);
  });
});

describe("values from the server never steer local paths", () => {
  // A server whose 409 is whatever the test says.
  let stub: ReturnType<typeof Bun.serve>;
  let conflict: Record<string, unknown>;
  beforeAll(() => {
    stub = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch: () => Response.json({ error: { code: "conflict", message: "stale", ...conflict } }, { status: 409 }),
    });
  });
  afterAll(() => void stub.stop(true));
  const env = () => ({ FOLIO_SERVER: `http://127.0.0.1:${stub.port}` });
  const target = "T".repeat(22);

  test("a version that is not a positive integer is refused, and nothing is deleted", async () => {
    const page = write("page.html", "<p>x</p>");
    const victim = write("victim/keep.txt", "keep");
    for (const live of ["/../../../victim", -1, 0, 1.5, null]) {
      conflict = { live, manifest: {} };
      const res = await folio(["publish", page, "--url", target, "--base", "1"], env());
      expect([live, res.code]).toEqual([live, 1]);
      expect(res.err).toContain("invalid version");
      expect(readFileSync(victim, "utf8")).toBe("keep");
    }
  });

  test("a 409 without a file list is refused cleanly", async () => {
    const page = write("page.html", "<p>x</p>");
    for (const manifest of [undefined, null, [], "x"]) {
      conflict = { live: 2, manifest };
      const res = await folio(["publish", page, "--url", target, "--base", "1"], env());
      expect([res.code, res.err]).toEqual([1, "folio: error: the server sent an invalid file list\n"]);
    }
  });
});

describe("local files", () => {
  test("an id in published.json that is not an artifact id is a config error", async () => {
    const page = write("page.html", "<p>x</p>");
    writeFileSync(join(config, "published.json"), JSON.stringify({ [realpathSync(page)]: { id: "../../x", version: 1 } }));
    const res = await folio(["publish", page]);
    expect(res.code).toBe(1);
    expect(res.err).toMatch(/^folio: config: .*published\.json/);
  });

  test("saving live files never deletes: a second conflict goes to the next free directory", async () => {
    const page = write("page.html", "<title>Mine</title>");
    const id = idOf((await folio(["publish", page])).out);
    const bump = async (base: number, html: string) => {
      const form = new FormData();
      form.set("base_version", String(base));
      form.set("page", html);
      expect((await api(`/api/artifacts/${id}/versions`, { method: "POST", body: form })).status).toBe(200);
    };
    await bump(1, "<title>Two</title>");
    const first = await folio(["publish", page]);
    expect(first.err).toContain(join(work, ".folio-live", id, "v2") + ".");
    const merged = join(work, ".folio-live", id, "v2", "index.html");
    writeFileSync(merged, "my merge in progress");
    const second = await folio(["publish", page]);
    expect(second.code).toBe(3);
    expect(second.err).toContain(join(work, ".folio-live", id, "v2-2") + ".");
    expect(readFileSync(merged, "utf8")).toBe("my merge in progress");
    expect(readFileSync(join(work, ".folio-live", id, "v2-2", "index.html"), "utf8")).toContain("<title>Two</title>");
  });

  test("read -o does not overwrite unless --force", async () => {
    const id = idOf((await folio(["publish", write("p.html", "<title>R</title>")])).out);
    const out = write("got.html", "keep me");
    const refused = await folio(["read", id, "-o", out]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("--force");
    expect(readFileSync(out, "utf8")).toBe("keep me");
    expect((await folio(["read", id, "-o", out, "--force"])).code).toBe(0);
    expect(readFileSync(out, "utf8")).toContain("<title>R</title>");
  });

  test("a config dir the CLI creates is private", async () => {
    const fresh = join(work, "new", "cfg");
    const page = write("p.html", "<p>x</p>");
    const res = await folio(["publish", page], { FOLIO_CONFIG: fresh, FOLIO_SERVER: r.app, FOLIO_TOKEN: token });
    expect(res.code).toBe(0);
    expect(statSync(fresh).mode & 0o777).toBe(0o700);
  });
});

describe("the binary", () => {
  test("the CLI import graph has no server in it, and bun run build:cli makes a binary that runs", async () => {
    const entry = join(import.meta.dir, "../src/cli/folio.ts");
    const bundled = await Bun.build({ entrypoints: [entry], target: "bun" });
    expect(bundled.success).toBe(true);
    const source = (await Promise.all(bundled.outputs.map((o) => o.text()))).join("\n");
    expect(source).not.toMatch(/puppeteer|CREATE TABLE|bun:sqlite/);

    const out = join(work, "folio-bin");
    const build = Bun.spawn(["bun", "build", entry, "--compile", "--outfile", out], { stdout: "pipe", stderr: "pipe" });
    expect(await build.exited).toBe(0);
    const run = Bun.spawn([out, "--help"], { stdout: "pipe", stderr: "pipe", env: cliEnv(config) });
    expect(await run.exited).toBe(0);
    expect(await new Response(run.stdout).text()).toContain("folio publish <page>");
  });
});
