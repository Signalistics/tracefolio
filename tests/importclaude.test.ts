import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FolioClient } from "../src/cli/client";
import { importClaudeDir, summarize } from "../src/cli/importclaude";
import { ConfigError } from "../src/cli/state";
import { createAgentToken } from "../src/domain/tokens";
import { cliEnv } from "./support/cli-env";
import { start, stop, type Running } from "./support/servers";

const FIXTURES = join(import.meta.dir, "fixtures/claude-export");
const PLAIN = "PlainPage0000000001";
const DOCS = "DocsFixture000000002";
const DESIGN = "DesignFixture0000003";
const ASSET = "0123456789abcdef0123456789abcdef";

let r: Running;
let token: string;
let dir: string; // a private copy of the fixtures, where the map is written
let client: FolioClient;

beforeEach(async () => {
  r = await start();
  token = createAgentToken(r.srv.db, "import-test", "bob");
  client = new FolioClient({ server: r.app, token });
  dir = await mkdtemp(join(tmpdir(), "folio-import-"));
  cpSync(FIXTURES, dir, { recursive: true });
});
afterEach(async () => {
  await stop(r);
  await rm(dir, { recursive: true, force: true });
});

const run = (opts = { dryRun: false }, c: FolioClient = client) => importClaudeDir(c, dir, opts);
const api = async (path: string) => (await (await fetch(r.app + path, { headers: { Authorization: `Bearer ${token}` } })).json()) as any;
const shown = (id: string) => api(`/api/artifacts/${id}`);
const mapOf = (): Record<string, any> => JSON.parse(readFileSync(join(dir, "import-map.json"), "utf8"));
const folioId = (claudeId: string): string => mapOf()[claudeId].folioId;
const text = async (claudeId: string, path = "index.html"): Promise<string> =>
  new TextDecoder().decode(await client.file(folioId(claudeId), path));
const count = async (): Promise<number> => (await api("/api/artifacts?limit=200")).items.length;
const edit = (claudeId: string, path: string, f: (text: string) => string) => {
  const file = join(dir, claudeId, path);
  writeFileSync(file, f(readFileSync(file, "utf8")));
};

// A client that counts the calls that write.
function counting(): { client: FolioClient; writes: string[] } {
  const writes: string[] = [];
  const proxy = new Proxy(client, {
    get(target, name, receiver) {
      const value = Reflect.get(target, name, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (["create", "publish", "uploadAsset", "runtime"].includes(String(name))) writes.push(String(name));
        return value.apply(target, args);
      };
    },
  });
  return { client: proxy, writes };
}

describe("plain pages", () => {
  test("imports page, file and asset", async () => {
    const report = await run();
    expect(report.failed).toEqual([]);
    const id = folioId(PLAIN);
    const s = await shown(id);
    expect(s.artifact.title).toBe("Plain fixture");
    expect(s.artifact.description).toBe("A plain page");
    expect(s.artifact.type).toBeNull();
    // meta.json and assets/ are not files of the page.
    expect(Object.keys(s.manifest).sort()).toEqual(["data/notes.json", "index.html", "style.css"]);
    expect(await text(PLAIN, "data/notes.json")).toBe('{"note":"kept as is"}\n');
    expect(s.versions.at(-1).label).toMatch(/^imported from claude\.ai \d{4}-\d{2}-\d{2}$/);

    const assets = (await api(`/api/artifacts/${id}/assets`)).assets;
    expect(assets).toHaveLength(1);
    expect(assets[0].filename).toBe(`${ASSET}.png`);
    expect(assets[0].contentType).toBe("image/png");
    // Every asset URL, in the page and in the stylesheet, now points at the uploaded copy.
    const page = await text(PLAIN);
    expect(page).toContain(`src="/_blob/${assets[0].id}"`);
    expect(page).not.toContain(ASSET);
    expect(await text(PLAIN, "style.css")).toBe(`.hero{background:url(/_blob/${assets[0].id})}\n`);
    expect(mapOf()[PLAIN].assets).toEqual({ [ASSET]: assets[0].id });
    // Capabilities from meta ride on the version.
    const caps = r.srv.db.query("SELECT capabilities FROM versions WHERE artifact_id = ? AND n = 1").get(id) as { capabilities: string };
    expect(JSON.parse(caps.capabilities)).toEqual({ downloads: {} });
  });

  test("everything imports private: no grants", async () => {
    await run();
    for (const claudeId of [PLAIN, DOCS, DESIGN]) expect((await shown(folioId(claudeId))).grants).toEqual([]);
  });

  test("a symlink is skipped and reported, never followed", async () => {
    symlinkSync("/etc/hostname", join(dir, PLAIN, "leak.txt"));
    const report = await run();
    expect(report.skipped).toEqual([{ claudeId: PLAIN, path: "leak.txt" }]);
    expect(Object.keys((await shown(folioId(PLAIN))).manifest)).not.toContain("leak.txt");
  });
});

describe("cross-links", () => {
  test("rewrites cross-links to the other artifact's Folio link, and leaves unknown ones", async () => {
    await run();
    const docsUrl = `${r.app}/a/${folioId(DOCS)}`;
    const plainUrl = `${r.app}/a/${folioId(PLAIN)}`;
    const plain = await text(PLAIN);
    expect(plain).toContain(`href="${docsUrl}"`);
    expect(plain).toContain("https://claude.ai/artifact/NotImported00000009");
    // The doc's own text and its page both link to the plain page; the query string is kept.
    expect(await text(DOCS, "document.md")).toContain(`(${plainUrl}?x=1)`);
    expect(await text(DOCS)).toContain(`href="${plainUrl}?x=1"`);
  });
});

describe("typed artifacts", () => {
  test("a Docs folder becomes a readable page; the viewer shell is not imported", async () => {
    const report = await run();
    expect(report.typed.sort()).toEqual([DESIGN, DOCS].sort());
    const s = await shown(folioId(DOCS));
    expect(s.artifact.type).toBe("docs");
    expect(s.artifact.title).toBe("Doc <b> & Title");
    expect(Object.keys(s.manifest).sort()).toEqual(["claude-meta.json", "document.md", "index.html"]);
    const page = await text(DOCS);
    expect(page).toContain("Hello <strong>world</strong> from the doc.");
    expect(page).toContain("<table>");
    expect(page).toContain("Imported copy of a claude.ai doc. Embedded charts and widgets are not included.");
    expect(page).toContain(`href="https://claude.ai/artifact/${DOCS}"`); // the original, not rewritten to itself
    expect(page).toContain("prefers-color-scheme:dark");
    expect(page).toContain("@media print");
    expect(page).not.toContain("VIEWER SHELL");
    expect(page).not.toContain("<script>"); // raw HTML in a document is shown as text
    expect(page).toContain("&lt;script&gt;");
    // Comments show nothing; a tab marker is a rule, except at the very start of the document.
    expect(page).not.toContain("&lt;!--");
    expect(page).not.toContain("tab:");
    expect(page).not.toContain("a plain comment");
    expect(page.match(/<hr>/g)).toHaveLength(1);
    expect(page.indexOf("<hr>")).toBeLessThan(page.indexOf("<h1>Biology</h1>"));
    expect(page.indexOf("<hr>")).toBeGreaterThan(page.indexOf("<table>"));
    expect(page.indexOf("<h1>Doc")).toBeLessThan(page.indexOf("<hr>"));
    expect(await text(DOCS, "document.md")).toContain("<!-- tab: Biology -->");
    expect(JSON.parse(await text(DOCS, "claude-meta.json")).type).toBe("Docs");
    // Typed versions carry no capabilities.
    const caps = r.srv.db.query("SELECT capabilities FROM versions WHERE artifact_id = ? AND n = 1").get(folioId(DOCS)) as { capabilities: string | null };
    expect(caps.capabilities).toBeNull();
  });

  test("links and images in a doc go only to http(s), mailto, #fragments and relative paths", async () => {
    edit(DOCS, "document.md", () => [
      "[a](&#106;avascript:alert(1))", "[b](JaVa&#x09;script:alert(2))", "[c](javascript&colon;alert(3))", "[d](  javascript:alert(4))",
      "[e](vbscript:x)", "![f](data:image/svg+xml;base64,AAAA)", "[ok1](https://ok.example/x?a=1&b=2)", "[ok2](mailto:a@b.example)",
      "[ok3](#top)", "[ok4](rel/page.html?a=1&b=2)", "![ok5](/_blob/abc)", "",
    ].join("\n\n"));
    await run();
    const page = await text(DOCS);
    expect(page.toLowerCase()).not.toContain("script:");
    expect(page).not.toContain("&#106;");
    expect(page).not.toContain("&colon;");
    expect(page).not.toContain("data:image");
    expect(page.match(/href=""/g)).toHaveLength(5);
    for (const good of ['href="https://ok.example/x?a=1&amp;b=2"', 'href="mailto:a@b.example"', 'href="#top"', 'href="rel/page.html?a=1&amp;b=2"', 'src="/_blob/abc"']) {
      expect(page).toContain(good);
    }
  });

  test("a Docs folder without document.md fails", async () => {
    rmSync(join(dir, DOCS, "document.md"));
    const report = await run();
    expect(report.failed).toEqual([{ claudeId: DOCS, error: expect.stringContaining("document.md") }]);
    expect(report.typed).toEqual([DESIGN]);
    expect(mapOf()[DOCS]).toBeUndefined();
  });

  test("a Design folder gets a placeholder page, its project files, and its assets", async () => {
    await run();
    const id = folioId(DESIGN);
    const s = await shown(id);
    expect(s.artifact.type).toBe("design");
    expect(s.artifact.title).toBe("Design fixture");
    expect(Object.keys(s.manifest).sort()).toEqual(["claude-meta.json", "index.html", "project/Main.dc.html", "project/canvas.json"]);
    const page = await text(DESIGN);
    expect(page).toContain("TraceFolio does not show the Design type.");
    expect(page).toContain('href="project/Main.dc.html"');
    expect(page).not.toContain("VIEWER SHELL");
    expect((await api(`/api/artifacts/${id}/assets`)).assets).toHaveLength(1);
    // Nothing needed rewriting, so it stays at its first version.
    expect(s.artifact.currentVersion).toBe(1);
  });
});

describe("reruns", () => {
  test("rerun unchanged does nothing: no write requests, versions stay", async () => {
    const first = await run();
    expect(first.imported).toHaveLength(3);
    const versions = async () => Promise.all([PLAIN, DOCS, DESIGN].map(async (c) => (await shown(folioId(c))).artifact.currentVersion));
    const before = await versions();
    const mapBefore = readFileSync(join(dir, "import-map.json"), "utf8");

    const spy = counting();
    const second = await run({ dryRun: false }, spy.client);
    expect(second.imported).toEqual([]);
    expect(second.unchanged.sort()).toEqual([DESIGN, DOCS, PLAIN].sort());
    expect(spy.writes).toEqual([]);
    expect(await versions()).toEqual(before);
    expect(readFileSync(join(dir, "import-map.json"), "utf8")).toBe(mapBefore);
    expect(await count()).toBe(3);
  });

  test("a re-download that only changes `updated` makes no new version, for a plain and a Docs folder", async () => {
    await run();
    const versions = async () => Promise.all([PLAIN, DOCS, DESIGN].map(async (c) => (await shown(folioId(c))).artifact.currentVersion));
    const before = await versions();
    for (const claudeId of [PLAIN, DOCS, DESIGN]) edit(claudeId, "meta.json", (t) => t.replace(/"updated": ?"[^"]*"/, '"updated":"2027-01-01"'));
    const spy = counting();
    const report = await run({ dryRun: false }, spy.client);
    expect(report.imported).toEqual([]);
    expect(report.unchanged.sort()).toEqual([DESIGN, DOCS, PLAIN].sort());
    expect(spy.writes).toEqual([]);
    expect(await versions()).toEqual(before);
    // A title change in a Docs folder still does.
    edit(DOCS, "meta.json", (t) => t.replace("Doc <b> & Title", "Renamed doc"));
    const renamed = await run();
    expect(renamed.imported.map((i) => i.claudeId)).toEqual([DOCS]);
    expect((await shown(folioId(DOCS))).artifact.title).toBe("Renamed doc");
  });

  test("a page with no assets or links stays at v1", async () => {
    mkdirSync(join(dir, "Simple00000000001"));
    writeFileSync(join(dir, "Simple00000000001/index.html"), "<title>Simple</title><p>x</p>");
    writeFileSync(join(dir, "Simple00000000001/meta.json"), JSON.stringify({ url: "https://claude.ai/artifact/Simple00000000001", title: "Simple", description: null, updated: "2026-11-01", type: null, capabilities: null }));
    const report = await run();
    expect(report.imported.find((i) => i.claudeId === "Simple00000000001")!.version).toBe(1);
  });

  test("capability names Folio does not take are dropped and reported, so the page still imports and re-imports", async () => {
    const ID = "Flags000000000001";
    mkdirSync(join(dir, ID));
    writeFileSync(join(dir, ID, "index.html"), "<title>Flags</title><p>v1</p>");
    const meta = (capabilities: unknown) =>
      writeFileSync(join(dir, ID, "meta.json"), JSON.stringify({ url: `https://claude.ai/artifact/${ID}`, title: "Flags", description: null, updated: "x", type: null, capabilities }));
    meta({ flags: { beta: true }, db: {}, paste: {}, desktop: {}, permissions: {} });
    const report = await run();
    expect(report.failed).toEqual([]);
    expect(report.dropped).toEqual([{ claudeId: ID, names: ["flags", "paste", "desktop", "permissions"] }]);
    expect(summarize(report).out).toContain(`dropped from ${ID}: flags, paste, desktop, permissions (Folio does not take them)\n`);
    const caps = () => (r.srv.db.query("SELECT capabilities FROM versions WHERE artifact_id = ? ORDER BY n DESC").get(folioId(ID)) as { capabilities: string }).capabilities;
    expect(JSON.parse(caps())).toEqual({ db: {} });
    // A changed download is published as a new version, with the same names dropped.
    writeFileSync(join(dir, ID, "index.html"), "<title>Flags</title><p>v2</p>");
    meta({ flags: {}, user: {} });
    const again = await run();
    expect(again.failed).toEqual([]);
    expect(again.imported.map((i) => i.claudeId)).toEqual([ID]);
    expect(again.dropped).toEqual([{ claudeId: ID, names: ["flags"] }]);
    expect(JSON.parse(caps())).toEqual({ user: {} });
    expect((await run({ dryRun: true })).dropped).toEqual([{ claudeId: ID, names: ["flags"] }]);
  });

  test("a changed source makes one new version with its files, and drops the ones it lost", async () => {
    await run();
    const before = (await shown(folioId(DESIGN))).artifact.currentVersion;
    edit(DESIGN, "project/Main.dc.html", () => "<p>main canvas, edited</p>\n");
    rmSync(join(dir, DESIGN, "project/canvas.json"));

    const report = await run();
    expect(report.imported).toEqual([{ claudeId: DESIGN, folioId: folioId(DESIGN), version: before + 1 }]);
    expect(report.unchanged.sort()).toEqual([DOCS, PLAIN].sort());
    const s = await shown(folioId(DESIGN));
    expect(s.artifact.currentVersion).toBe(before + 1);
    expect(Object.keys(s.manifest).sort()).toEqual(["claude-meta.json", "index.html", "project/Main.dc.html"]);
    expect(await text(DESIGN, "project/Main.dc.html")).toBe("<p>main canvas, edited</p>\n");
    expect(await count()).toBe(3);
  });

  test("a changed source whose artifact was edited in Folio is reported failed, never forced", async () => {
    await run();
    const id = folioId(DESIGN);
    const form = new FormData();
    form.set("base_version", String((await shown(id)).artifact.currentVersion));
    form.set("page", "<title>Mine</title><p>my edit</p>");
    expect((await fetch(`${r.app}/api/artifacts/${id}/versions`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form })).status).toBe(200);
    const live = (await shown(id)).artifact.currentVersion;

    edit(DESIGN, "project/Main.dc.html", () => "<p>changed</p>\n");
    const report = await run();
    expect(report.failed).toEqual([{ claudeId: DESIGN, error: expect.stringMatching(/^conflict:/) }]);
    expect((await shown(id)).artifact.currentVersion).toBe(live);
    expect(await text(DESIGN)).toContain("my edit");
  });

  test("a folder that failed is imported on a later run without duplicating the rest", async () => {
    mkdirSync(join(dir, "BrokenNoIndex0001"));
    writeFileSync(join(dir, "BrokenNoIndex0001/meta.json"), JSON.stringify({ url: "https://claude.ai/artifact/BrokenNoIndex0001", title: "Broken", description: null, updated: "x", type: null, capabilities: null }));
    const first = await run();
    expect(first.failed).toEqual([{ claudeId: "BrokenNoIndex0001", error: expect.stringContaining("index.html") }]);
    expect(first.imported.map((i) => i.claudeId).sort()).toEqual([DESIGN, DOCS, PLAIN].sort());
    expect(await count()).toBe(3);

    writeFileSync(join(dir, "BrokenNoIndex0001/index.html"), "<title>Fixed</title>");
    const second = await run();
    expect(second.failed).toEqual([]);
    expect(second.imported.map((i) => i.claudeId)).toEqual(["BrokenNoIndex0001"]);
    expect(await count()).toBe(4);
  });
});

describe("dry run and bad input", () => {
  test("dry run writes nothing: no artifacts, no map", async () => {
    const spy = counting();
    const report = await run({ dryRun: true }, spy.client);
    expect(report.dryRun).toBe(true);
    expect(report.imported.map((i) => i.claudeId).sort()).toEqual([DESIGN, DOCS, PLAIN].sort());
    expect(report.typed.sort()).toEqual([DESIGN, DOCS].sort());
    expect(spy.writes).toEqual([]);
    expect(existsSync(join(dir, "import-map.json"))).toBe(false);
    expect(await count()).toBe(0);
  });

  test("one bad folder does not stop the rest; each failure says why", async () => {
    mkdirSync(join(dir, "NoIndexHere00001"));
    writeFileSync(join(dir, "NoIndexHere00001/meta.json"), JSON.stringify({ url: "https://claude.ai/artifact/NoIndexHere00001", title: "x", description: null, updated: "x", type: null, capabilities: null }));
    mkdirSync(join(dir, "short"));
    mkdirSync(join(dir, "NoMetaHere000001"));
    writeFileSync(join(dir, "NoMetaHere000001/index.html"), "<p>x</p>");
    mkdirSync(join(dir, "CdnRefused000001"));
    writeFileSync(join(dir, "CdnRefused000001/index.html"), '<script src="https://evil.example/x.js"></script>');
    writeFileSync(join(dir, "CdnRefused000001/meta.json"), JSON.stringify({ url: "https://claude.ai/artifact/CdnRefused000001", title: "cdn", description: null, updated: "x", type: null, capabilities: null }));

    const report = await run();
    const failures = Object.fromEntries(report.failed.map((f) => [f.claudeId, f.error]));
    expect(Object.keys(failures).sort()).toEqual(["CdnRefused000001", "NoIndexHere00001", "NoMetaHere000001", "short"]);
    expect(failures.short).toContain("not a claude artifact id");
    expect(failures.NoIndexHere00001).toContain("index.html");
    expect(failures.NoMetaHere000001).toContain("meta.json");
    expect(failures.CdnRefused000001).toContain("https://evil.example/x.js");
    expect(failures.CdnRefused000001).toMatch(/^[a-z_]+: /); // the API's own error code
    expect(report.imported.map((i) => i.claudeId).sort()).toEqual([DESIGN, DOCS, PLAIN].sort());
    expect(await count()).toBe(3);
  });

  test("a damaged map refuses to run and creates nothing", async () => {
    writeFileSync(join(dir, "import-map.json"), "{ not json");
    await expect(run()).rejects.toBeInstanceOf(ConfigError);
    writeFileSync(join(dir, "import-map.json"), JSON.stringify({ [PLAIN]: { folioId: "nope" } }));
    await expect(run()).rejects.toThrow(/damaged/);
    await expect(run({ dryRun: true })).rejects.toThrow(/damaged/);
    expect(await count()).toBe(0);
    expect(readFileSync(join(dir, "import-map.json"), "utf8")).toContain("nope");
  });
});

describe("the command", () => {
  const folio = async (...args: string[]) => {
    const proc = Bun.spawn(["bun", join(import.meta.dir, "../src/cli/folio.ts"), ...args], {
      cwd: dir, stdout: "pipe", stderr: "pipe", env: cliEnv(join(dir, "no-config"), { FOLIO_SERVER: r.app, FOLIO_TOKEN: token }),
    });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code: await proc.exited, out, err };
  };

  test("import-claude prints a summary and exits 0; a failed folder makes it exit 1", async () => {
    const dry = await folio("import-claude", dir, "--dry-run");
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("dry run, nothing written: would import 3, unchanged 0, typed 2, failed 0");
    expect(existsSync(join(dir, "import-map.json"))).toBe(false);

    const ok = await folio("import-claude", dir);
    expect([ok.code, ok.err]).toEqual([0, ""]);
    expect(ok.out).toContain("imported 3, unchanged 0, typed 2, failed 0");
    expect(ok.out).toMatch(new RegExp(`imported ${PLAIN} -> [0-9A-Za-z]{22} v2`));

    mkdirSync(join(dir, "NoIndexHere00001"));
    writeFileSync(join(dir, "NoIndexHere00001/meta.json"), JSON.stringify({ url: "https://claude.ai/artifact/NoIndexHere00001", title: "x", description: null, updated: "x", type: null, capabilities: null }));
    const bad = await folio("import-claude", dir);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("failed NoIndexHere00001: no index.html");
    expect(bad.out).toContain("unchanged 3");
  });

  test("import-claude needs a directory", async () => {
    expect((await folio("import-claude", join(dir, "nope"))).code).toBe(2);
    expect((await folio("import-claude")).code).toBe(2);
  });
});

describe("db rows", () => {
  const DB_ART = "DbTracker0000000001";
  const DB_ASSET = "fedcba9876543210fedcba9876543210";

  function makeDbFolder(docs: Record<string, unknown>, capabilities: Record<string, unknown> | null = { db: {}, user: {} }): void {
    const folder = join(dir, DB_ART);
    mkdirSync(join(folder, "assets"), { recursive: true });
    writeFileSync(join(folder, "index.html"), `<title>Tracker</title><img src="https://claude.ai/assets/${DB_ASSET}">`);
    writeFileSync(join(folder, "assets", `${DB_ASSET}.png`), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    writeFileSync(
      join(folder, "meta.json"),
      JSON.stringify({ url: `https://claude.ai/artifact/${DB_ART}`, title: "Tracker", description: null, updated: "2026-12-11", type: null, capabilities }),
    );
    writeFileSync(join(folder, "db.json"), JSON.stringify(docs, null, 2));
  }

  test("imports db.json rows with asset/cross-link rewrites and {self} paths, excluding db.json from files", async () => {
    makeDbFolder({
      "items/alpha": {
        title: "Alpha",
        count: 3,
        done: false,
        note: null,
        thumb: `https://claude.ai/files/${DB_ASSET}?v=1`,
        links: [`https://claude.ai/artifact/${DOCS}`, "https://claude.ai/artifact/NotImported00000009"],
      },
      "data/users/{self}/prefs": { theme: "dark", nested: { ref: `https://claude.ai/artifact/${PLAIN}` } },
    });

    const drySpy = counting();
    const dry = await run({ dryRun: true }, drySpy.client);
    expect(dry.failed).toEqual([]);
    expect(dry.dbRows).toBe(2);
    expect(drySpy.writes).toEqual([]);
    expect(summarize(dry).out).toContain("db rows 2");

    const report = await run();
    expect(report.failed).toEqual([]);
    expect(report.dbRows).toBe(2);
    expect(summarize(report).out).toContain("db rows 2");

    const id = folioId(DB_ART);
    const s = await shown(id);
    expect(Object.keys(s.manifest)).not.toContain("db.json");
    const assetId = mapOf()[DB_ART].assets[DB_ASSET];
    expect(assetId).toBeTruthy();

    const alpha = (await client.runtime(id, s.artifact.currentVersion, "db", "get", [{ path: "items/alpha" }])) as { exists: boolean; data: any };
    expect(alpha.exists).toBe(true);
    expect(alpha.data).toEqual({
      title: "Alpha",
      count: 3,
      done: false,
      note: null,
      thumb: `/_blob/${assetId}`,
      links: [`${r.app}/a/${folioId(DOCS)}`, "https://claude.ai/artifact/NotImported00000009"],
    });

    const me = (await client.runtime(id, s.artifact.currentVersion, "user", "me", [])) as { id: string };
    const prefs = (await client.runtime(id, s.artifact.currentVersion, "db", "get", [{ path: `data/users/${me.id}/prefs` }])) as { exists: boolean; data: any };
    expect(prefs.exists).toBe(true);
    expect(prefs.data).toEqual({ theme: "dark", nested: { ref: `${r.app}/a/${folioId(PLAIN)}` } });
  });

  test("reruns skip unchanged db rows, preserve Folio edits, and update changed rows without bumping version", async () => {
    makeDbFolder({
      "items/a": { text: "one" },
      "items/b": { text: "two" },
    });
    const first = await run();
    expect(first.failed).toEqual([]);
    expect(first.dbRows).toBe(2);

    const id = folioId(DB_ART);
    const versionAfterFirst = (await shown(id)).artifact.currentVersion;

    // Simulate live edits in TraceFolio: edit items/a and add a brand-new row items/live.
    await client.runtime(id, versionAfterFirst, "db", "set", [{ path: "items/a", data: { text: "edited in folio" } }]);
    await client.runtime(id, versionAfterFirst, "db", "set", [{ path: "items/live", data: { text: "created in folio" } }]);

    // Unchanged rerun makes zero write calls and preserves Folio's live edits.
    const spy = counting();
    const second = await run({ dryRun: false }, spy.client);
    expect(second.failed).toEqual([]);
    expect(second.imported).toEqual([]);
    expect(second.dbRows).toBe(0);
    expect(spy.writes).toEqual([]);
    expect(((await client.runtime(id, versionAfterFirst, "db", "get", [{ path: "items/a" }])) as any).data).toEqual({ text: "edited in folio" });

    // Edit items/b and add items/c in db.json: only those two rows write, version stays, items/a and items/live stay.
    writeFileSync(
      join(dir, DB_ART, "db.json"),
      JSON.stringify({ "items/a": { text: "one" }, "items/b": { text: "two-v2" }, "items/c": { text: "three" } }),
    );
    const dryUpdate = await run({ dryRun: true });
    expect(dryUpdate.dbRows).toBe(2);
    expect(dryUpdate.imported.map((i) => i.claudeId)).toEqual([DB_ART]);

    const spyUpdate = counting();
    const third = await run({ dryRun: false }, spyUpdate.client);
    expect(third.failed).toEqual([]);
    expect(third.dbRows).toBe(2);
    expect(third.imported).toEqual([{ claudeId: DB_ART, folioId: id, version: versionAfterFirst }]);
    expect(spyUpdate.writes).toEqual(["runtime", "runtime"]);
    expect((await shown(id)).artifact.currentVersion).toBe(versionAfterFirst);

    expect(((await client.runtime(id, versionAfterFirst, "db", "get", [{ path: "items/a" }])) as any).data).toEqual({ text: "edited in folio" });
    expect(((await client.runtime(id, versionAfterFirst, "db", "get", [{ path: "items/b" }])) as any).data).toEqual({ text: "two-v2" });
    expect(((await client.runtime(id, versionAfterFirst, "db", "get", [{ path: "items/c" }])) as any).data).toEqual({ text: "three" });
    expect(((await client.runtime(id, versionAfterFirst, "db", "get", [{ path: "items/live" }])) as any).data).toEqual({ text: "created in folio" });
  });

  test("rejects invalid db.json files and missing db capability without stopping other folders", async () => {
    const cases: [string, string, Record<string, unknown> | null, string][] = [
      ["BadJsonDb000000001", "{ not json", { db: {} }, "not valid JSON"],
      ["ArrayDb00000000002", "[]", { db: {} }, "JSON object"],
      ["OddPathDb000000003", JSON.stringify({ items: { a: 1 } }), { db: {} }, "even number of segments"],
      ["BadSelfDb000000004", JSON.stringify({ "data/{self}x/a/b": { a: 1 } }), { db: {} }, "db.json path"],
      ["ScalarRowDb0000005", JSON.stringify({ "items/a": "nope" }), { db: {} }, "must be a JSON object"],
      ["NoCapDb00000000006", JSON.stringify({ "items/a": { x: 1 } }), { downloads: {} }, "does not declare db"],
      ["NoUserSelfDb000007", JSON.stringify({ "data/users/{self}/prefs": { x: 1 } }), { db: {} }, "does not declare user"],
    ];
    for (const [id, dbText, caps] of cases) {
      mkdirSync(join(dir, id));
      writeFileSync(join(dir, id, "index.html"), `<title>${id}</title>`);
      writeFileSync(join(dir, id, "meta.json"), JSON.stringify({ url: `https://claude.ai/artifact/${id}`, title: id, description: null, updated: "x", type: null, capabilities: caps }));
      writeFileSync(join(dir, id, "db.json"), dbText);
    }
    // Non-empty db.json on a typed artifact is also refused.
    writeFileSync(join(dir, DOCS, "db.json"), JSON.stringify({ "items/a": { x: 1 } }));

    const report = await run();
    const failures = Object.fromEntries(report.failed.map((f) => [f.claudeId, f.error]));
    for (const [id, , , expected] of cases) expect(failures[id]).toContain(expected);
    expect(failures[DOCS]).toContain("typed artifacts cannot import db.json rows");
    expect(report.imported.map((i) => i.claudeId).sort()).toEqual([DESIGN, PLAIN].sort());
  });

  test("damaged db field in import-map.json refuses to run", async () => {
    await run();
    const map = mapOf();
    map[PLAIN].db = { "items/a": 123 };
    writeFileSync(join(dir, "import-map.json"), JSON.stringify(map));
    await expect(run()).rejects.toThrow(/damaged/);
  });
});
