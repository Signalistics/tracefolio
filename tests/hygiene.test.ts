// The hygiene gate: nothing tied to one person's machine, network or name may be in a tracked file.
// It reads every file `git ls-files` lists (text only; bun.lock is skipped) and checks both the text
// and the file name, failing with the file and line of each hit. The built-in patterns always run.
// A developer may also keep a `.release-deny` file (git-ignored, one entry per line) of names that
// must never appear; each is matched as a whole word, ignoring case, and a hit names only the file
// and line, never the word.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { INDEX_FILE } from "../src/domain/paths";

const ROOT = join(import.meta.dir, "..");
const SKIPPED = new Set(["bun.lock"]);
const TEST_ADDRESS = "// test address";

// An octet written in decimal, with leading zeros allowed (a zero-padded address is the same address).
const OCTET = "0*(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const PRIVATE_IPV4 = [
  "0*10\\." + OCTET, // 10/8 (every entry is its first two octets; the other two follow)
  "0*172\\.0*(?:1[6-9]|2\\d|3[01])", // 172.16/12
  "0*192\\.0*168", // 192.168/16
  "0*100\\.0*(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])", // 100.64/10: carrier-grade NAT, Tailscale
  "0*169\\.0*254", // 169.254/16: link-local
];

type Pattern = { why: string; regex: RegExp; testAddress?: boolean };
const PATTERNS: Pattern[] = [
  {
    why: "private IPv4 address",
    regex: new RegExp(`(?<![\\d.])(?:${PRIVATE_IPV4.map((p) => `${p}\\.${OCTET}\\.${OCTET}`).join("|")})(?!\\d|\\.\\d)`),
    testAddress: true,
  },
  {
    // Unique-local (prefix fc or fd) and link-local (prefix fe80 through febf); loopback and the
    // documentation range are not in them.
    why: "private IPv6 address",
    regex: /(?<![\w:.])(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f])(?::{1,2}[0-9a-f]{0,4})+(?![\w])/i,
    testAddress: true,
  },
  {
    // /home/<name>, /Users/<name> and C:\Users\<name> (one or two backslashes, as in a JS string), at the end
    // of the line or before a quote, space or slash. A placeholder such as /home/<user> or a bare /home/
    // is not a name and is let through; a literal name after it is a hit, so write <user>.
    why: "a home folder path",
    regex: /(?<![\w.~-])(?:\/(?:home|Users)\/[\w.-]+|[A-Za-z]:\\{1,2}Users\\{1,2}[\w.-]+)(?![\w.-])/i,
  },
  { why: "a mount-point path", regex: /(?<![\w.-])\/mnt\//i },
  { why: "a .local host name", regex: /\b[A-Za-z0-9-]+\.local\b/i },
];

type Hit = { line: number; why: string; text: string | null };

const escapeRegex = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// `file` is the repo-relative path of what is scanned ("" for a bare name). A line marked "// test address"
// may hold an address, but only in a file under tests/. `text` is null for a deny-list hit: the report
// must not repeat the word it matched.
function scan(content: string, deny: string[], file: string): Hit[] {
  const denyRegexes = deny.map((word) => new RegExp(`(?<!\\w)${escapeRegex(word)}(?!\\w)`, "i"));
  const mayMark = file.startsWith("tests/");
  const hits: Hit[] = [];
  content.split("\n").forEach((line, index) => {
    const marked = mayMark && line.includes(TEST_ADDRESS);
    for (const { why, regex, testAddress } of PATTERNS) {
      const found = regex.exec(line);
      if (found && !(marked && testAddress)) hits.push({ line: index + 1, why, text: found[0] });
    }
    if (denyRegexes.some((regex) => regex.test(line))) hits.push({ line: index + 1, why: "an entry of .release-deny", text: null });
  });
  return hits;
}

function readDenyList(): string[] {
  const file = join(ROOT, ".release-deny");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));
}

function trackedFiles(): string[] {
  const res = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  if (res.exitCode !== 0) throw new Error(`git ls-files failed: ${res.stderr.toString()}`);
  return res.stdout.toString().split("\0").filter((f) => f !== "" && !SKIPPED.has(f));
}

const isBinary = (data: Buffer) => data.subarray(0, 8192).includes(0);

describe("the scanner", () => {
  const lines = (...text: string[]) => scan(text.join("\n"), [], "src/a.ts").map((h) => h.line);
  const home = "/ho" + "me", users = "/Us" + "ers", mnt = "/m" + "nt", loc = ".lo" + "cal", drive = "C:\\Us" + "ers";

  test("private IPv4 ranges are hits, public, loopback and unspecified addresses are not", () => {
    expect(lines("a 10.0.0.1 b", "c 172.16.4.5", "d 172.31.255.255", "e 192.168.0.9")).toEqual([1, 2, 3, 4]); // test address
    expect(lines("172.15.0.1", "172.32.0.1", "192.169.1.1", "11.0.0.1", "127.0.0.1", "0.0.0.0", "8.8.8.8", "10.0.0.256")).toEqual([]); // test address
    expect(lines("version 1.10.0.1.5", "v110.0.0.1")).toEqual([]);
  });

  test("leading zeros, carrier-grade NAT and link-local addresses are hits too", () => {
    expect(lines("192.168.001.6", "010.0.0.1", "0172.016.0.1", "100.64.0.1", "100.127.255.254", "169.254.169.254")).toEqual([1, 2, 3, 4, 5, 6]); // test address
    expect(lines("100.63.255.1", "100.128.0.1", "100.0.0.1", "169.253.0.1", "169.255.0.1", "192.0.2.1", "198.51.100.9", "203.0.113.7")).toEqual([]); // test address
  });

  test("IPv6 unique-local and link-local addresses are hits; loopback and documentation addresses are not", () => {
    expect(lines("fd00::1", "fdab:1234:5678::9", "fc00::1", "fe80::1%eth0", "FE80::1", "febf::1", "[fd12:3456::1]:8796")).toEqual([1, 2, 3, 4, 5, 6, 7]); // test address
    expect(lines("::1", "[::1]:8796", "2001:db8::1", "fec0::1", "fe80", "fd00", "deadbeef:fd00::1", "fde")).toEqual([]); // test address
  });

  test("a line marked as a test address is let through, but only in a file under tests/, and only for addresses", () => {
    const marked = "const a = '10.1.2.3'; // test address"; // test address
    expect(scan(marked, [], "tests/a.test.ts")).toEqual([]);
    expect(scan(marked, [], "src/a.ts").map((h) => h.why)).toEqual(["private IPv4 address"]);
    expect(scan(marked, [], "docs/a.md")).toHaveLength(1);
    expect(scan(`'${mnt}/x'  // test address`, [], "tests/a.test.ts")).toHaveLength(1);
  });

  test("home folders are hits at the end of a line, before a quote or space, in the Windows form and in any case", () => {
    expect(lines(`cd ${home}/ann/x`, `${users}/ann/`, `HOME=${home}/ann`, `"${home}/ann"`, `'${users}/ann' x`, `at ${home}/ann`, `${home.toUpperCase()}/ann`)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(lines(`${drive}\\ann\\x`, `${drive.toLowerCase()}\\ann\\`, `"${drive}\\\\ann\\\\x"`, `C:${users}/ann`, `${drive}\\ann`)).toEqual([1, 2, 3, 4, 5]);
  });

  test("a placeholder, a bare folder, a relative path and a URL path are not home folders", () => {
    expect(lines(`${home}/<user>/x`, `${users}/<name>/`, `${home}/`, `at ${home} now`, "~/projects/x", `https://example.com${home}/a/b`, `docs${users}/x`, `${drive}\\<user>`)).toEqual([]);
  });

  test("mount points and .local host names are hits in any case; localhost and localStorage are not", () => {
    expect(lines(`${mnt}/data`, `${mnt.toUpperCase()}/data`, `https://box${loc}:8796`, `https://BOX${loc.toUpperCase()}`, `Box${loc[0]}${loc.slice(1).replace("l", "L")}`)).toEqual([1, 2, 3, 4, 5]);
    expect(lines("http://localhost:8796", "window.localStorage", "docs" + mnt + "/x", "box.locale")).toEqual([]);
  });

  test("deny words match whole words, ignoring case, and the report never carries the word", () => {
    const hits = scan("Methods\nan ACME order\nacme-sales is a thing\nacmes\ntimeout", ["acme", "methods"], "src/a.ts");
    expect(hits.map((h) => h.line)).toEqual([1, 2, 3]);
    expect(hits.every((h) => h.text === null)).toBe(true);
    expect(scan("sunday", ["sun"], "src/a.ts")).toEqual([]);
  });

  test("a deny entry that starts or ends with a symbol still matches, escaped, and not inside a longer word", () => {
    const deny = ["c++", "-x", "a.b", "(z)"];
    expect(scan("I like C++ a lot", deny, "src/a.ts")).toHaveLength(1);
    expect(scan("a -x b", deny, "src/a.ts")).toHaveLength(1);
    expect(scan("see (z) here", deny, "src/a.ts")).toHaveLength(1);
    expect(scan("a.b", deny, "src/a.ts")).toHaveLength(1);
    expect(scan("aXb abc++ a-x ", deny, "src/a.ts")).toEqual([]);
  });

  test("a file name is scanned by the same rules, and the marker never excuses it", () => {
    const named = (file: string) => scan(file, ["acme"], "").map((h) => h.why);
    expect(named("docs/ACME-notes.md")).toEqual(["an entry of .release-deny"]);
    expect(named(`notes/box${loc}.txt`)).toEqual(["a .local host name"]);
    expect(named("notes/10.0.0.1.txt")).toEqual(["private IPv4 address"]); // test address
    expect(named("docs/readme.md")).toEqual([]);
  });
});

describe("tracked files", () => {
  test("no personal address, path, host name or name is in any of them, in text or in the file name", () => {
    const deny = readDenyList();
    const problems: string[] = [];
    trackedFiles().forEach((file, index) => {
      // A deny hit in a name would print the name, and with it the word: name the position instead.
      for (const hit of scan(file, deny, "")) {
        const where = hit.text === null ? `file #${index + 1} of git ls-files` : file;
        problems.push(`${where}: its name has ${hit.why}${hit.text === null ? "" : ` (${hit.text})`}`);
      }
      const path = join(ROOT, file);
      if (!existsSync(path)) return; // tracked, deleted from the working tree: nothing to read
      const data = readFileSync(path);
      if (isBinary(data)) return;
      for (const hit of scan(data.toString("utf8"), deny, file)) {
        problems.push(`${file}:${hit.line}: ${hit.why}${hit.text === null ? "" : ` (${hit.text})`}`);
      }
    });
    expect(problems).toEqual([]);
  });
});

// The licence files: Folio is MIT, every package it names is listed with its own licence, and the copy of
// claude.ai's documentation used while building Folio stays out of the tree (docs/page-api.md is Folio's own).
describe("licensing", () => {
  test("no tracked file is under runtime/contract/", () => {
    expect(trackedFiles().filter((f) => f.startsWith("runtime/contract/"))).toEqual([]);
  });

  test("LICENSE is there and names the copyright holder", () => {
    const file = join(ROOT, "LICENSE");
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toContain("Signalistics");
  });

  test("every dependency and devDependency in package.json is in THIRD_PARTY_NOTICES.md, at its version", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
    const file = join(ROOT, "THIRD_PARTY_NOTICES.md");
    const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
    const missing = Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })
      .filter(([name, version]) => !lines.some((line) => line.includes(`\`${name}\``) && line.includes(version)))
      .map(([name, version]) => `${name} ${version}`);
    expect(missing).toEqual([]);
  });
});

// The install guide is where a stranger learns the settings, so every FOLIO_* name a tracked file under
// src/ or examples/ mentions is in it: the server's settings, the folio command's and the folio-admin
// wrapper's. Comments are scanned too, which only asks for more. Three names are not settings and are
// let through: FOLIO_NEXT and FOLIO_SANDBOX are placeholders in the UI's HTML templates, and FOLIO_PAGE
// is a constant in src/ui/shell.js.
const NOT_SETTINGS = new Set(["FOLIO_NEXT", "FOLIO_SANDBOX", "FOLIO_PAGE"]);

describe("docs", () => {
  test("every FOLIO_* name in src/ and examples/ appears in docs/install.md", () => {
    const names = new Set<string>();
    for (const file of trackedFiles().filter((f) => f.startsWith("src/") || f.startsWith("examples/"))) {
      const data = readFileSync(join(ROOT, file));
      if (isBinary(data)) continue;
      for (const name of data.toString("utf8").match(/\bFOLIO_[A-Z0-9_]+/g) ?? []) {
        if (!NOT_SETTINGS.has(name)) names.add(name);
      }
    }
    for (const name of ["FOLIO_DATA", "FOLIO_SERVER", "FOLIO_TOKEN", "FOLIO_CONFIG", "FOLIO_ENV_FILE", "FOLIO_LIMIT_VIDEO_BYTES"]) {
      expect(names).toContain(name); // the scan reaches the server, the command, the wrapper and the limits
    }
    const file = join(ROOT, "docs", "install.md");
    const guide = existsSync(file) ? readFileSync(file, "utf8") : "";
    expect([...names].filter((name) => !new RegExp(`\\b${name}\\b`).test(guide)).sort()).toEqual([]);
  });
});

// The viewer shell is served as plain JS modules and cannot import a .ts constant, so it keeps its own
// copy of the entry file's name. This keeps that copy equal to INDEX_FILE.
describe("copies the shell keeps", () => {
  test("src/ui/bridge-helpers.js sends the entry file named by INDEX_FILE as the page", () => {
    const source = readFileSync(join(ROOT, "src", "ui", "bridge-helpers.js"), "utf8");
    expect(source).toContain(`if (path === ${JSON.stringify(INDEX_FILE)}) {\n      form.set("page", blob);`);
  });

  // The pins are drawn inside the page's frame, which cannot load the shell's stylesheet, so the runtime
  // writes the viewer's light colours for them again.
  test("runtime/src/comments.ts draws the pins in the colours of src/ui/tokens.css", () => {
    const tokens = readFileSync(join(ROOT, "src", "ui", "tokens.css"), "utf8");
    const runtime = readFileSync(join(ROOT, "runtime", "src", "comments.ts"), "utf8");
    const light = (name: string) => new RegExp(`^  --${name}: (#[0-9a-f]{6});$`, "m").exec(tokens)?.[1]; // the first, :root's
    expect(runtime).toContain(`background: ${light("pin")};`);
    expect(runtime).toContain(`color: ${light("pin-text")};`);
    expect(runtime).toContain(`solid ${light("accent")};`);
  });
});
