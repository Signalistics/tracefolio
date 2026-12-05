// examples/ holds what a person copies and edits to run Folio for real: a systemd unit, a Caddy
// reverse proxy and a backup script. These tests keep them honest: placeholders stay placeholders,
// the content site never receives cookies, and the backup copies everything a restore needs.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const EXAMPLES = join(import.meta.dir, "..", "examples");
const BACKUP = join(EXAMPLES, "backup.sh");
const ADMIN = join(EXAMPLES, "folio-admin");
const text = (name: string) => readFileSync(join(EXAMPLES, name), "utf8");

describe("folio.service", () => {
  const unit = text("folio.service");
  const directives = unit.split("\n").filter((l) => l !== "" && !l.startsWith("#"));

  test("the three placeholders are where the person must fill them in, and nothing else is specific", () => {
    expect(directives).toContain("User=<user>");
    expect(directives).toContain("WorkingDirectory=<folio dir>");
    expect(directives).toContain("ExecStart=<bun> <folio dir>/src/server.ts");
    expect(unit).not.toMatch(/%h|\/home\/|\/mnt\/|\.bun\//);
  });

  test("a missing settings file is not an error, and a crash restarts it", () => {
    expect(directives).toContain("EnvironmentFile=-/etc/folio/folio.env");
    expect(directives).toContain("Restart=on-failure");
  });
});

describe("caddy.example", () => {
  const caddy = text("caddy.example");
  const live = caddy.split("\n").filter((l) => !l.startsWith("#"));
  // The first two site blocks, which are the live ones; the gateway variant is commented out.
  const block = (host: string) => {
    const start = live.findIndex((l) => l.startsWith(`${host} {`));
    expect(start).toBeGreaterThanOrEqual(0);
    const end = live.findIndex((l, i) => i > start && l === "}");
    return live.slice(start, end + 1).join("\n");
  };

  test("two different example.com names, each proxying its own loopback port", () => {
    expect(block("folio.example.com")).toContain("reverse_proxy 127.0.0.1:8796");
    expect(block("content.example.com")).toContain("reverse_proxy 127.0.0.1:8797");
  });

  test("the content site never receives the Cookie header, and the app site is not told to drop it", () => {
    expect(block("content.example.com")).toContain("header_up -Cookie");
    expect(block("folio.example.com")).not.toContain("Cookie");
  });

  test("the gateway variant is there but commented out, and strips the key and identity from the content site", () => {
    expect(live.join("\n")).not.toContain("Folio-Gateway-Key");
    const commented = caddy.split("\n").filter((l) => l.startsWith("#")).join("\n");
    for (const header of ["Folio-Gateway-Key", "Remote-User", "Remote-Groups"]) {
      expect(commented).toContain(`header_up -${header}`);
    }
    expect(commented).toContain("header_up Folio-Gateway-Key {file.");
  });
});

describe("folio-admin", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "folio-admin-wrapper-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const admin = (env: Record<string, string>, ...args: string[]) => {
    const res = Bun.spawnSync(["bash", ADMIN, ...args], {
      env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: dir, ...env }, stdout: "pipe", stderr: "pipe",
    });
    return { code: res.exitCode, out: res.stdout.toString(), err: res.stderr.toString() };
  };

  test("reads the settings file, so the admin commands see the data folder the service uses", () => {
    const data = join(dir, "data");
    writeFileSync(join(dir, "folio.env"), `FOLIO_DATA=${data}\n`);
    expect(admin({ FOLIO_ENV_FILE: join(dir, "folio.env") }, "user", "add", "alice", "--admin").code).toBe(0);
    expect(existsSync(join(data, "folio.db"))).toBe(true);
    const listed = admin({ FOLIO_ENV_FILE: join(dir, "folio.env") }, "user", "list");
    expect(listed.code).toBe(0);
    expect(listed.out).toContain("alice");
  });

  test("with no settings file it uses the environment it was given", () => {
    const data = join(dir, "from-env");
    expect(admin({ FOLIO_ENV_FILE: join(dir, "missing.env"), FOLIO_DATA: data }, "user", "list").code).toBe(0);
    expect(existsSync(join(data, "folio.db"))).toBe(true);
  });
});

describe("backup.sh", () => {
  let dir: string;
  let data: string;
  let dest: string;
  const backup = (...args: string[]) => {
    const res = Bun.spawnSync(["bash", BACKUP, ...args], { env: { PATH: process.env.PATH!, HOME: dir }, stdout: "pipe", stderr: "pipe" });
    return { code: res.exitCode, out: res.stdout.toString(), err: res.stderr.toString() };
  };
  const mode = (path: string) => statSync(path).mode & 0o777;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "folio-backup-"));
    data = join(dir, "data");
    dest = join(dir, "copy");
    mkdirSync(join(data, "blobs", "ab"), { recursive: true });
    mkdirSync(join(data, "import"));
    writeFileSync(join(data, "blobs", "ab", "cdef"), "blob bytes");
    writeFileSync(join(data, "import", "map.json"), "{}");
    writeFileSync(join(data, "token-secret"), "t".repeat(64), { mode: 0o600 });
    writeFileSync(join(data, "id-secret"), "i".repeat(64), { mode: 0o600 });
    writeFileSync(join(data, "model-secrets.key"), "m".repeat(64), { mode: 0o600 });
    const db = new Database(join(data, "folio.db"), { create: true });
    db.run("PRAGMA journal_mode = WAL");
    db.run("CREATE TABLE t (n INTEGER)");
    db.run("INSERT INTO t VALUES (42)");
    db.close();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("copies the database, the files and the secrets, privately", () => {
    const res = backup(data, dest);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    const copy = new Database(join(dest, "folio.db"), { readonly: true });
    expect(copy.query("SELECT n FROM t").all()).toEqual([{ n: 42 }]);
    copy.close();
    expect(readFileSync(join(dest, "blobs", "ab", "cdef"), "utf8")).toBe("blob bytes");
    expect(readFileSync(join(dest, "import", "map.json"), "utf8")).toBe("{}");
    expect(readFileSync(join(dest, "token-secret"), "utf8")).toBe("t".repeat(64));
    expect(readFileSync(join(dest, "id-secret"), "utf8")).toBe("i".repeat(64));
    expect(readFileSync(join(dest, "model-secrets.key"), "utf8")).toBe("m".repeat(64));
    expect(mode(dest)).toBe(0o700);
    expect(mode(join(dest, "token-secret"))).toBe(0o600);
    expect(mode(join(dest, "id-secret"))).toBe(0o600);
    expect(mode(join(dest, "model-secrets.key"))).toBe(0o600);
    expect(readdirSync(join(dest, "daily")).filter((f) => /^folio-\d{4}-\d{2}-\d{2}\.db$/.test(f))).toHaveLength(1);
  });

  test("a secret that is not a file is said so on stderr, and the rest is still copied", () => {
    rmSync(join(data, "id-secret"));
    const res = backup(data, dest);
    expect(res.code).toBe(0);
    expect(res.err).toContain("no id-secret");
    expect(existsSync(join(dest, "id-secret"))).toBe(false);
    expect(existsSync(join(dest, "token-secret"))).toBe(true);
  });

  test("a purged file stays in the backup", () => {
    expect(backup(data, dest).code).toBe(0);
    rmSync(join(data, "blobs", "ab", "cdef"));
    expect(backup(data, dest).code).toBe(0);
    expect(existsSync(join(dest, "blobs", "ab", "cdef"))).toBe(true);
  });

  test("a folder name with a single quote is refused up front, before anything is read or made", () => {
    const quoted = join(dir, "it's");
    for (const args of [[data, quoted], [`${data}'`, dest]]) {
      const res = backup(...args);
      expect(res.code).toBe(2);
      expect(res.err).toContain("single quote");
    }
    expect(existsSync(quoted)).toBe(false);
    expect(existsSync(dest)).toBe(false);
  });

  test("both folders are required, and a folder with no database is refused", () => {
    expect(backup(data).code).toBe(2);
    expect(backup().code).toBe(2);
    const empty = join(dir, "empty");
    mkdirSync(join(empty, "blobs"), { recursive: true });
    const res = backup(empty, dest);
    expect(res.code).toBe(1);
    expect(res.err).toContain("no database");
    expect(existsSync(dest)).toBe(false);
  });
});
