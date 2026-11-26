// Installing an update: the checks before anything moves, the database copy, moving the git checkout
// to the release tag, `bun install`, moving back when that fails, one install at a time, the route,
// the server clearing the installed version waiting for a restart when it starts, and folio-admin's `update apply`. Everything
// runs against real git in temp folders: a bare "origin" holding tags v0.1.0 and v0.2.0, and a clone
// at v0.1.0. Nothing reaches the network: the origin is a local path and the only dependency is a
// local `file:` package (bun keeps no lockfile for a package with no dependencies at all).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { run } from "../src/admin";
import { appHandler } from "../src/http/app";
import { createAgentToken } from "../src/domain/tokens";
import { LOCK_STALE_MS, applyUpdate, gitEnv, preflight } from "../src/domain/selfupdate";
import { UpdateError, installDir, recordUpdate, updateStatus, type UpdateErrorCode } from "../src/domain/updates";
import { parentIsSystemd, restartForUpdate } from "../src/server";
import { openDb } from "../src/store/db";
import { GATEWAY, start, startQuietServer, stop, type Running } from "./support/servers";

setDefaultTimeout(60_000);

// Found once, so a test that empties the PATH can still look at the checkout.
const GIT = Bun.which("git")!;
// A throwaway identity, given on each command; no git config is touched.
const GIT_FLAGS = [
  "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false",
  "-c", "core.hooksPath=/dev/null", "-c", "init.defaultBranch=main",
];

function sh(cwd: string, cmd: string[]): string {
  const p = Bun.spawnSync(cmd, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}
const git = (cwd: string, ...args: string[]) => sh(cwd, [GIT, ...GIT_FLAGS, ...args]);
const bunInstall = (cwd: string, ...flags: string[]) => sh(cwd, [process.execPath, "install", ...flags]);
const head = (cwd: string) => git(cwd, "rev-parse", "HEAD");
const commitOf = (cwd: string, ref: string) => git(cwd, "rev-parse", `${ref}^{commit}`);
const onBranch = (cwd: string) => Bun.spawnSync([GIT, "symbolic-ref", "-q", "HEAD"], { cwd }).exitCode === 0;

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

// A bare origin with v0.1.0 (lightweight tag) and v0.2.0 (annotated). With `brokenLock`, v0.2.0's
// package.json gains a dependency its bun.lock does not have, so `bun install --frozen-lockfile` fails.
async function makeOrigin(root: string, brokenLock: boolean): Promise<string> {
  const work = join(root, "work");
  await mkdir(work, { recursive: true });
  git(work, "init", "-q", "-b", "main");
  await writeFile(join(work, ".gitignore"), "node_modules\n");
  await writeJson(join(work, "dep", "package.json"), { name: "dep", version: "1.0.0" });
  await writeJson(join(work, "package.json"), { name: "fx", version: "0.1.0", dependencies: { dep: "file:./dep" } });
  bunInstall(work);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "0.1.0");
  git(work, "tag", "v0.1.0");
  if (brokenLock) {
    await writeJson(join(work, "dep2", "package.json"), { name: "dep2", version: "1.0.0" });
    await writeJson(join(work, "package.json"), { name: "fx", version: "0.2.0", dependencies: { dep: "file:./dep", dep2: "file:./dep2" } });
  } else {
    await writeJson(join(work, "package.json"), { name: "fx", version: "0.2.0", dependencies: { dep: "file:./dep" } });
    bunInstall(work);
  }
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "0.2.0");
  git(work, "tag", "-a", "v0.2.0", "-m", "0.2.0");
  const origin = join(root, "origin.git");
  git(root, "clone", "-q", "--bare", work, origin);
  return origin;
}

// A clone of `origin` at v0.1.0 on main, its dependencies installed.
function cloneAt010(origin: string, root: string): string {
  const clone = join(root, `clone-${crypto.randomUUID()}`);
  git(root, "clone", "-q", origin, clone);
  git(clone, "reset", "-q", "--hard", "v0.1.0");
  bunInstall(clone, "--frozen-lockfile");
  return clone;
}

function setLatest(db: Database, version: string | null, tag: string | null): void {
  db.query("UPDATE update_state SET latest_version = ?, latest_tag = ?, latest_url = ? WHERE id = 1")
    .run(version, tag, version === null ? null : `https://example.com/releases/${tag}`);
}

async function refusal(p: Promise<unknown>): Promise<UpdateError> {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(UpdateError);
  return err as UpdateError;
}

let root: string;
let origin: string;
let brokenOrigin: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "folio-selfupdate-"));
  origin = await makeOrigin(join(root, "good"), false);
  brokenOrigin = await makeOrigin(join(root, "broken"), true);
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("applyUpdate", () => {
  let data: string;
  let db: Database;
  let restarts: string[];
  let restartAnswer: boolean;
  const restart = (to: string) => (restarts.push(to), restartAnswer);
  const apply = (dir: string, version = "0.2.0") => applyUpdate(db, { dataDir: data }, { dir, version, bun: process.execPath, restart });
  const backups = () => join(data, "backups");
  const lockFile = () => join(data, "update.lock");

  beforeEach(async () => {
    data = await mkdtemp(join(root, "data-"));
    db = openDb(data);
    setLatest(db, "0.2.0", "v0.2.0");
    restarts = [];
    restartAnswer = true;
  });
  afterEach(() => {
    db.close();
  });

  test("installDir is the folder holding src/server.ts", () => {
    expect(existsSync(join(installDir(), "src", "server.ts"))).toBe(true);
  });

  test("applies 0.2.0: HEAD at the tag's commit on main, a 600 database copy in a 700 folder, the outcome recorded, restart asked once", async () => {
    const clone = cloneAt010(origin, root);
    const result = await apply(clone);
    expect(head(clone)).toBe(commitOf(clone, "v0.2.0"));
    expect(onBranch(clone)).toBe(true);
    expect(result).toMatchObject({ from: "0.1.0", to: "0.2.0", restarting: true });
    expect(restarts).toEqual(["0.2.0"]);

    expect(dirname(result.backup)).toBe(backups());
    expect(basename(result.backup)).toMatch(/^folio-0\.1\.0-\d{8}T\d{6}\.\d{3}Z\.db$/);
    expect(statSync(backups()).mode & 0o777).toBe(0o700);
    expect(statSync(result.backup).mode & 0o777).toBe(0o600);
    const copy = new Database(result.backup, { readonly: true });
    try {
      expect(copy.query("SELECT latest_version FROM update_state WHERE id = 1").get()).toEqual({ latest_version: "0.2.0" });
    } finally {
      copy.close();
    }

    const status = updateStatus(db, null);
    expect(status.lastUpdate).toMatchObject({ from: "0.1.0", to: "0.2.0", error: null });
    expect(Date.parse(status.lastUpdate!.at)).toBeGreaterThan(Date.now() - 60_000);
    expect(status).toMatchObject({ state: "restart_needed", installedVersion: "0.2.0" });
  });

  test("when the server cannot restart itself, it says so: restarting false, restart needed", async () => {
    restartAnswer = false;
    const clone = cloneAt010(origin, root);
    expect(await apply(clone)).toMatchObject({ restarting: false });
    expect(updateStatus(db, null).installedVersion).toBe("0.2.0");
  });

  test("the release tag is fetched as a local tag, so the rollback steps can check out tags later", async () => {
    const clone = cloneAt010(origin, root);
    git(clone, "tag", "-d", "v0.2.0"); // as in a clone made before v0.2.0 was tagged
    await apply(clone);
    expect(commitOf(clone, "refs/tags/v0.2.0")).toBe(head(clone));
  });

  test("a detached clone moves with checkout --detach and stays detached", async () => {
    const clone = cloneAt010(origin, root);
    git(clone, "checkout", "-q", "--detach", "v0.1.0");
    await apply(clone);
    expect(head(clone)).toBe(commitOf(clone, "v0.2.0"));
    expect(onBranch(clone)).toBe(false);
  });

  // Each refusal leaves the checkout, the data folder and the recorded outcome as they were.
  async function expectRefused(dir: string, code: UpdateErrorCode, version = "0.2.0"): Promise<UpdateError> {
    const before = existsSync(join(dir, ".git")) ? head(dir) : null;
    const err = await refusal(apply(dir, version));
    expect(err.code).toBe(code);
    if (before !== null) expect(head(dir)).toBe(before);
    expect(existsSync(backups())).toBe(false);
    expect(existsSync(lockFile())).toBe(false);
    expect(updateStatus(db, null).lastUpdate).toBeNull();
    expect(restarts).toEqual([]);
    return err;
  }

  test("a local edit to a tracked file: local_changes, with the manual steps", async () => {
    const clone = cloneAt010(origin, root);
    await writeFile(join(clone, "package.json"), `${await Bun.file(join(clone, "package.json")).text()} `);
    const err = await expectRefused(clone, "local_changes");
    expect(err.message).toContain("v0.2.0");
    expect(err.message).toContain("bun install --frozen-lockfile");
  });

  test("an untracked file is not a local change", async () => {
    const clone = cloneAt010(origin, root);
    await writeFile(join(clone, "notes.txt"), "mine");
    await apply(clone);
    expect(head(clone)).toBe(commitOf(clone, "v0.2.0"));
  });

  test("a clone ahead of the tag (an extra local commit): not_fast_forward", async () => {
    const clone = cloneAt010(origin, root);
    await writeFile(join(clone, "extra.txt"), "local work");
    git(clone, "add", "extra.txt");
    git(clone, "commit", "-q", "-m", "local");
    await expectRefused(clone, "not_fast_forward");
  });

  test("a folder that is not a git checkout, or only a folder inside one: not_git, with git's own words", async () => {
    const plain = await expectRefused(await mkdtemp(join(root, "plain-")), "not_git");
    expect(plain.message).toContain("not a git repository"); // git's stderr, as "dubious ownership" would be
    const clone = cloneAt010(origin, root);
    const inside = await expectRefused(join(clone, "dep"), "not_git");
    expect(inside.message).toContain(`inside the one at ${clone}`);
  });

  test("a clone with no origin remote: no_origin, said plainly", async () => {
    const clone = cloneAt010(origin, root);
    git(clone, "remote", "remove", "origin");
    const err = await expectRefused(clone, "no_origin");
    expect(err.message).toContain("this checkout has no origin remote");
  });

  test("no git on the PATH: no_git", async () => {
    const clone = cloneAt010(origin, root);
    const path = process.env.PATH;
    process.env.PATH = await mkdtemp(join(root, "empty-path-"));
    try {
      await expectRefused(clone, "no_git");
    } finally {
      process.env.PATH = path;
    }
  });

  test("a tag the origin does not have: tag_missing", async () => {
    setLatest(db, "0.3.0", "v0.3.0");
    await expectRefused(cloneAt010(origin, root), "tag_missing", "0.3.0");
  });

  test("the tag fetched is the one stored, as the release gave it, never rebuilt with a v", async () => {
    setLatest(db, "0.2.0", "0.2.0"); // the origin's tag is v0.2.0, so the stored "0.2.0" is not there
    await expectRefused(cloneAt010(origin, root), "tag_missing");
  });

  test("a version that is not the stored latest: version_mismatch, before anything is looked at", async () => {
    await expectRefused(await mkdtemp(join(root, "plain-")), "version_mismatch", "0.3.0");
    await expectRefused(await mkdtemp(join(root, "plain-")), "version_mismatch", "v0.2.0");
    setLatest(db, null, null);
    await expectRefused(await mkdtemp(join(root, "plain-")), "version_mismatch");
  });

  test("bun install failing on the new tag: HEAD back at the old commit, dependencies reinstalled, the error recorded, no restart", async () => {
    const clone = cloneAt010(brokenOrigin, root);
    const old = head(clone);
    await rm(join(clone, "node_modules"), { recursive: true, force: true }); // so the reinstall shows
    const err = await refusal(apply(clone));
    expect(err.code).toBe("update_failed");
    expect(head(clone)).toBe(old);
    expect(onBranch(clone)).toBe(true);
    expect(git(clone, "status", "--porcelain", "--untracked-files=no")).toBe("");
    expect(existsSync(join(clone, "node_modules", "dep", "package.json"))).toBe(true);
    expect(restarts).toEqual([]);
    const status = updateStatus(db, null);
    expect(status.lastUpdate).toMatchObject({ from: "0.1.0", to: "0.2.0" });
    expect(status.lastUpdate!.error).toContain("bun install");
    expect(status.installedVersion).toBeNull();
  });

  test("one install at a time: a second call while one runs is update_running; once it ends, calls go on", async () => {
    const clone = cloneAt010(origin, root);
    const first = apply(clone);
    expect((await refusal(apply(clone))).code).toBe("update_running");
    await first;
    expect(head(clone)).toBe(commitOf(clone, "v0.2.0"));
    expect((await refusal(apply(clone, "9.9.9"))).code).toBe("version_mismatch");
  });

  test("installing the commit already checked out is refused: already_current, no second copy, no restart", async () => {
    const clone = cloneAt010(origin, root);
    const first = await apply(clone);
    restarts = [];
    const recorded = updateStatus(db, null).lastUpdate;
    const err = await refusal(apply(clone));
    expect(err.code).toBe("already_current");
    expect(err.message).toContain("v0.2.0");
    expect(err.message).not.toContain("To update by hand"); // already there: no steps to take
    expect(head(clone)).toBe(commitOf(clone, "v0.2.0"));
    expect((await Array.fromAsync(new Bun.Glob("*").scan(backups())))).toEqual([basename(first.backup)]);
    expect(restarts).toEqual([]);
    expect(updateStatus(db, null).lastUpdate).toEqual(recorded); // still the first install's
  });

  // A process that is still running, and the pid of one that has ended.
  const sleeper = () => Bun.spawn(["sleep", "30"]);
  async function deadPid(): Promise<number> {
    const p = Bun.spawn(["true"]);
    await p.exited;
    return p.pid;
  }
  const writeLock = (pid: number, startedAt: Date) => writeFile(lockFile(), JSON.stringify({ pid, startedAt: startedAt.toISOString() }));

  test("the lock spans processes: a lock file held by a live process is update_running, and stays", async () => {
    const other = sleeper();
    try {
      await writeLock(other.pid, new Date());
      const clone = cloneAt010(origin, root);
      const err = await refusal(apply(clone));
      expect(err.code).toBe("update_running");
      expect(head(clone)).toBe(commitOf(clone, "v0.1.0"));
      expect(existsSync(lockFile())).toBe(true);
      expect(existsSync(backups())).toBe(false);
    } finally {
      other.kill();
    }
  });

  test("a lock left by a process that has ended, or one older than any install can take, is taken over and removed after", async () => {
    await writeLock(await deadPid(), new Date());
    const clone = cloneAt010(origin, root);
    await apply(clone);
    expect(head(clone)).toBe(commitOf(clone, "v0.2.0"));
    expect(existsSync(lockFile())).toBe(false);

    const other = sleeper();
    try {
      await writeLock(other.pid, new Date(Date.now() - LOCK_STALE_MS - 60_000));
      await apply(cloneAt010(origin, root));
      expect(existsSync(lockFile())).toBe(false);
    } finally {
      other.kill();
    }
  });

  test("a lock naming this process, which is not installing, was left by an earlier process with the same pid: taken over", async () => {
    await writeLock(process.pid, new Date());
    const clone = cloneAt010(origin, root);
    await apply(clone);
    expect(head(clone)).toBe(commitOf(clone, "v0.2.0"));
    expect(existsSync(lockFile())).toBe(false);
  });

  test("preflight answers ok, or the reason and its code", async () => {
    const clone = cloneAt010(origin, root);
    expect(await preflight(clone, "v0.2.0")).toMatchObject({ ok: true });
    expect(await preflight(clone, "v0.3.0")).toMatchObject({ ok: false, code: "tag_missing" });
    expect(head(clone)).toBe(commitOf(clone, "v0.1.0"));
  });
});

describe("git never prompts", () => {
  test("gitEnv: no terminal prompt, ssh in batch mode, unless the person chose their own ssh command", () => {
    expect(gitEnv({ PATH: "/bin" }, false)).toEqual({ PATH: "/bin", GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" });
    expect(gitEnv({ GIT_SSH_COMMAND: "ssh -i key" }, false)).toEqual({ GIT_SSH_COMMAND: "ssh -i key", GIT_TERMINAL_PROMPT: "0" });
    expect(gitEnv({ GIT_SSH: "/usr/bin/plink" }, false)).toEqual({ GIT_SSH: "/usr/bin/plink", GIT_TERMINAL_PROMPT: "0" });
    expect(gitEnv({}, true)).toEqual({ GIT_TERMINAL_PROMPT: "0" });
  });

  // A stand-in `ssh` on the PATH records how it was called and fails, so nothing reaches the network.
  async function withFakeSsh(run: (log: string, ssh: string) => Promise<void>): Promise<void> {
    const bin = await mkdtemp(join(root, "bin-"));
    const log = join(bin, "ssh.log");
    const ssh = join(bin, "ssh");
    await writeFile(ssh, `#!/bin/sh\necho "$@" >> '${log}'\nexit 255\n`);
    await chmod(ssh, 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      await run(log, ssh);
    } finally {
      process.env.PATH = path;
    }
  }
  // The runner's own ssh settings would be kept, so they are set aside here.
  const saved = { GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND, GIT_SSH: process.env.GIT_SSH };
  beforeEach(() => {
    delete process.env.GIT_SSH_COMMAND;
    delete process.env.GIT_SSH;
  });
  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) if (value !== undefined) process.env[name] = value;
  });

  test("an ssh origin is asked in batch mode", async () => {
    await withFakeSsh(async (log) => {
      const clone = cloneAt010(origin, root);
      git(clone, "remote", "set-url", "origin", "ssh://git@example.invalid/tracefolio.git");
      expect(await preflight(clone, "v0.2.0")).toMatchObject({ ok: false, code: "fetch_failed" });
      expect(await readFile(log, "utf8")).toContain("-o BatchMode=yes");
    });
  });

  test("core.sshCommand set in the clone is kept", async () => {
    await withFakeSsh(async (log, ssh) => {
      const clone = cloneAt010(origin, root);
      git(clone, "remote", "set-url", "origin", "ssh://git@example.invalid/tracefolio.git");
      git(clone, "config", "core.sshCommand", `${ssh} -o Mine=yes`);
      expect(await preflight(clone, "v0.2.0")).toMatchObject({ ok: false, code: "fetch_failed" });
      const called = await readFile(log, "utf8");
      expect(called).toContain("-o Mine=yes");
      expect(called).not.toContain("BatchMode");
    });
  });
});

describe("POST /api/updates/apply", () => {
  let r: Running;
  const as = (name: string) => ({ ...GATEWAY, "Remote-User": name });
  const applyAs = (headers: Record<string, string>, body: unknown) => fetch(`${r.app}/api/updates/apply`, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  async function errorCode(res: Response, status: number): Promise<string> {
    expect(res.status).toBe(status);
    return ((await res.json()) as { error: { code: string } }).error.code;
  }
  beforeAll(async () => {
    r = await start({ FOLIO_ADMINS: "bob" });
    setLatest(r.srv.db, "99.0.0", "v99.0.0");
  });
  afterAll(async () => {
    await stop(r);
  });

  test("only an admin person: a member is 403 not_admin, an agent 403 needs_person", async () => {
    expect(await errorCode(await applyAs(as("carol"), { version: "99.0.0" }), 403)).toBe("not_admin");
    const agent = { Authorization: `Bearer ${createAgentToken(r.srv.db, "bobs-bot", "bob")}` };
    expect(await errorCode(await applyAs(agent, { version: "99.0.0" }), 403)).toBe("needs_person");
  });

  test("a version that is not the stored latest is version_mismatch; a bad body is bad_request; GET is 405", async () => {
    expect(await errorCode(await applyAs(as("bob"), { version: "98.0.0" }), 400)).toBe("version_mismatch");
    for (const body of [{}, { version: 99 }, { version: "99.0.0", other: 1 }]) {
      expect(await errorCode(await applyAs(as("bob"), body), 400)).toBe("bad_request");
    }
    expect((await fetch(`${r.app}/api/updates/apply`, { headers: as("bob") })).status).toBe(405);
    expect(updateStatus(r.srv.db, null).lastUpdate).toBeNull();
  });

  test("an install lifts the idle timeout for its own request", async () => {
    const lifted: number[] = [];
    const server = { requestIP: () => ({ address: "127.0.0.1" }), timeout: (_req: Request, seconds: number) => void lifted.push(seconds) };
    const req = new Request(`${r.app}/api/updates/apply`, {
      method: "POST", headers: { ...as("bob"), "Content-Type": "application/json" }, body: JSON.stringify({ version: "98.0.0" }),
    });
    expect(await errorCode(await appHandler(r.srv.db, r.cfg)(req, server), 400)).toBe("version_mismatch");
    expect(lifted).toEqual([0]);
  });
});

describe("the server's restart after an install", () => {
  function fakeProcess(env: Record<string, string | undefined>, systemdParent = true) {
    const fake = {
      env, parentIsSystemd: () => systemdParent, logged: [] as string[], exits: [] as number[], timers: [] as { run: () => void; ms: number }[], stops: 0,
      log: (line: string) => void fake.logged.push(line),
      exit: (code: number) => void fake.exits.push(code),
      later: (run: () => void, ms: number) => void fake.timers.push({ run, ms }),
      server: { stop: async () => void fake.stops++ },
    };
    return fake;
  }

  test("started by systemd: says why, and after a second stops as usual and exits 75", async () => {
    const p = fakeProcess({ INVOCATION_ID: "abc" });
    const restart = restartForUpdate(p.server, p);
    expect(restart("0.2.0")).toBe(true);
    expect(p.logged).toEqual(["folio restarting to finish the update to 0.2.0"]);
    expect(p.timers.map((t) => t.ms)).toEqual([1000]);
    expect([p.stops, p.exits]).toEqual([0, []]); // the answer goes out first
    p.timers[0]!.run();
    expect(p.stops).toBe(1);
    await Bun.sleep(0);
    expect(p.exits).toEqual([75]);
    expect(p.timers.map((t) => t.ms)).toEqual([1000, 5000]); // a stop that hangs still exits
  });

  test("not under systemd: false, and nothing stops or exits", () => {
    const p = fakeProcess({});
    expect(restartForUpdate(p.server, p)("0.2.0")).toBe(false);
    expect([p.logged, p.timers, p.stops, p.exits]).toEqual([[], [], 0, []]);
  });

  test("INVOCATION_ID inherited by a process systemd did not start (a shell in a unit): false, nothing stops", () => {
    const p = fakeProcess({ INVOCATION_ID: "abc" }, false);
    expect(restartForUpdate(p.server, p)("0.2.0")).toBe(false);
    expect([p.logged, p.timers, p.stops, p.exits]).toEqual([[], [], 0, []]);
  });

  test("parentIsSystemd reads the parent's name from /proc; anything unreadable is not systemd", async () => {
    const proc = await mkdtemp(join(root, "proc-"));
    for (const [pid, comm] of [["10", "systemd\n"], ["11", "bash\n"], ["12", "systemd-run\n"]] as const) {
      await mkdir(join(proc, pid));
      await writeFile(join(proc, pid, "comm"), comm);
    }
    expect(parentIsSystemd(proc, 10)).toBe(true);
    expect(parentIsSystemd(proc, 11)).toBe(false);
    expect(parentIsSystemd(proc, 12)).toBe(false);
    expect(parentIsSystemd(proc, 13)).toBe(false);
    expect(parentIsSystemd(join(root, "no-proc"), 10)).toBe(false);
  });
});

describe("the server's start", () => {
  test("a fresh start runs the code on disk, so no installed version waits for a restart", async () => {
    const r = await start();
    try {
      await r.srv.stop();
      const db = openDb(r.dir);
      recordUpdate(db, { from: "0.1.0", to: "0.2.0", at: new Date(), error: null });
      expect(updateStatus(db, null)).toMatchObject({ state: "restart_needed", installedVersion: "0.2.0" });
      db.close();
      r.srv = startQuietServer(r.cfg);
      expect(updateStatus(r.srv.db, null)).toMatchObject({ installedVersion: null });
      expect(updateStatus(r.srv.db, null).state).not.toBe("restart_needed");
    } finally {
      await stop(r);
    }
  });
});

describe("folio-admin update apply", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(root, "admin-"));
  });

  async function admin(...argv: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const env = {
      FOLIO_DATA: dir, FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_UPDATE_URL: "http://127.0.0.1:9/releases/latest",
      FOLIO_PUBLIC_APP_ORIGIN: "https://folio.example.org", FOLIO_PUBLIC_CONTENT_ORIGIN: "https://content.example.org", FOLIO_TRUST_PROXY: "1",
    };
    const code = await run(argv, env, { out: (l) => out.push(l), err: (l) => err.push(l) });
    return { code, out, err };
  }

  test("needs exactly one version: usage error, exit 2", async () => {
    expect((await admin("update", "apply")).code).toBe(2);
    expect((await admin("update", "apply", "1.0.0", "2.0.0")).code).toBe(2);
  });

  test("a version that is not the latest seen: the reason, exit 1", async () => {
    const res = await admin("update", "apply", "99.0.0");
    expect(res.code).toBe(1);
    expect(res.err.at(-1)).toContain("99.0.0");
  });
});
