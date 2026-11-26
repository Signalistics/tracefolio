// Domain rule: installing an update. Moves the install's git checkout to the release an admin named
// (only the latest one updates.ts stored, by the tag exactly as the release gave it), after a copy of
// the database, then installs its dependencies; when that fails it moves back and installs the old
// ones. One install at a time, across processes (the server and folio-admin): a lock file in the data
// folder. Whether the process can restart itself is the caller's (the server knows if systemd will
// start it again); the outcome is recorded in updates.ts.
import type { Database } from "bun:sqlite";
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config";
import { UpdateError, parseVersion, recordUpdate, updateStatus, versionIn, type InstallRefusal } from "./updates";

const GIT_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 300_000;
const MAX_ERROR_CHARS = 1000; // of a child's stderr, kept in the recorded error
// Longer than any install can take: 11 git commands at 60 s and 2 bun installs at 300 s are 21 minutes.
// A lock older than this was left by a process that died (or whose pid was reused).
export const LOCK_STALE_MS = 30 * 60_000;

type Ran = { ok: boolean; code: number | null; out: string; err: string };

// One child process, never through a shell, in `dir`. Past `timeoutMs` it is killed. A child ended by
// a signal has its output not waited for (a grandchild, such as git's transport helper, may still hold
// the pipes).
async function runIn(dir: string, cmd: string[], timeoutMs: number, env: Record<string, string | undefined>): Promise<Ran> {
  const proc = Bun.spawn(cmd, { cwd: dir, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, timeoutMs);
  const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  clearTimeout(timer);
  if (proc.signalCode !== null) {
    output.catch(() => {});
    const why = timedOut ? `did not finish within ${timeoutMs / 1000} s and was killed` : `was ended by ${proc.signalCode}`;
    return { ok: false, code: null, out: "", err: `${cmd[0]} ${why}` };
  }
  const [out, err] = await output;
  return { ok: code === 0, code, out: out.trim(), err: err.trim().slice(-MAX_ERROR_CHARS) };
}

type Git = (...args: string[]) => Promise<Ran>;

const NO_SSH_PROMPT = "ssh -o BatchMode=yes";

// The environment git runs with: it never asks for anything, since a prompt would hang the install.
// GIT_TERMINAL_PROMPT=0 stops HTTPS credential prompts; ssh (an ssh origin) is told BatchMode=yes, so a
// key with a passphrase fails at once instead of asking for it. Someone who chose their own ssh command
// (GIT_SSH_COMMAND, GIT_SSH or core.sshCommand) keeps theirs: ours would override it.
export function gitEnv(base: Record<string, string | undefined>, sshCommandConfigured: boolean): Record<string, string | undefined> {
  const own = sshCommandConfigured || base.GIT_SSH_COMMAND !== undefined || base.GIT_SSH !== undefined;
  return { ...base, GIT_TERMINAL_PROMPT: "0", ...(own ? {} : { GIT_SSH_COMMAND: NO_SSH_PROMPT }) };
}

// git in `dir`, or null when it is not on the PATH.
async function gitIn(dir: string): Promise<Git | null> {
  const git = Bun.which("git", { PATH: process.env.PATH ?? "" });
  if (git === null) return null;
  const configured = await runIn(dir, [git, "config", "--get", "core.sshCommand"], GIT_TIMEOUT_MS, gitEnv(process.env, true));
  const env = gitEnv(process.env, configured.ok && configured.out !== "");
  return (...args) => runIn(dir, [git, ...args], GIT_TIMEOUT_MS, env);
}

const install = (dir: string, bun: string) => runIn(dir, [bun, "install", "--frozen-lockfile"], INSTALL_TIMEOUT_MS, process.env);

export type Preflight = { ok: true; commit: string } | { ok: false; reason: string; code: InstallRefusal };

// Whether `dir` can move to `tag`: git is on the PATH, `dir` is the top of a git checkout with no changes
// to tracked files and an origin remote, origin has the tag, and the tag's commit comes after the
// checked-out one (and is not that one). On success, the commit to move to. The checkout is never
// touched here, but once the tag is fetched (the last three checks) it stays as a local tag
// (refs/tags/<tag>, so the rollback steps can check it out later), refused or not.
export async function preflight(dir: string, tag: string): Promise<Preflight> {
  parseVersion(tag); // the tag goes into a refspec: only vX.Y.Z or X.Y.Z
  const refuse = (code: InstallRefusal, reason: string): Preflight => ({ ok: false, code, reason });
  const git = await gitIn(dir);
  if (git === null) return refuse("no_git", "git is not on the PATH");
  // git's own words matter here: a checkout owned by another user is refused as "dubious ownership".
  const top = await git("rev-parse", "--show-toplevel");
  if (!top.ok) return refuse("not_git", `${dir} is not a git checkout${top.err ? `: ${top.err}` : ""}`);
  if (realpathSync(top.out) !== realpathSync(dir)) return refuse("not_git", `${dir} is not a git checkout (it is inside the one at ${top.out})`);
  const changes = await git("status", "--porcelain", "--untracked-files=no");
  if (!changes.ok) return refuse("not_git", `git status failed in ${dir}: ${changes.err}`);
  if (changes.out !== "") return refuse("local_changes", `${dir} has changes to tracked files (see git status)`);
  if (!(await git("remote", "get-url", "origin")).ok) return refuse("no_origin", "this checkout has no origin remote");
  const remote = await git("ls-remote", "--exit-code", "origin", `refs/tags/${tag}`);
  if (remote.code === 2) return refuse("tag_missing", `origin has no tag ${tag}`);
  if (!remote.ok) return refuse("fetch_failed", `could not ask origin for ${tag}: ${remote.err}`);
  const fetched = await git("fetch", "--quiet", "--no-tags", "origin", `+refs/tags/${tag}:refs/tags/${tag}`);
  if (!fetched.ok) return refuse("fetch_failed", `could not fetch ${tag} from origin: ${fetched.err}`);
  const commit = await git("rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`);
  if (!commit.ok) return refuse("fetch_failed", `${tag} on origin does not name a commit`);
  const current = await git("rev-parse", "HEAD");
  if (current.ok && current.out === commit.out) return refuse("already_current", `${dir} is already at ${tag}`);
  const ahead = await git("merge-base", "--is-ancestor", "HEAD", commit.out);
  if (!ahead.ok) return refuse("not_fast_forward", `${tag} does not come after the checked-out commit (it is not a fast-forward)${ahead.err ? `: ${ahead.err}` : ""}`);
  return { ok: true, commit: commit.out };
}

const manualSteps = (dir: string, tag: string): string =>
  `To update by hand, in ${dir}: git fetch origin tag ${tag}, then git merge --ff-only ${tag} (git checkout --detach ${tag} when detached), ` +
  "then bun install --frozen-lockfile, then restart TraceFolio.";

// 2026-11-26T14:39:00.123Z → 20261126T143900.123Z: to the millisecond, so two installs a second apart
// (a failed one and a retry) each get their own copy.
const stamp = (at: Date): string => at.toISOString().replace(/[-:]/g, "");

// A copy of the database in <data>/backups (700), the file 600: VACUUM INTO fills the empty file made
// here with that mode. The way back if the new version's migrations go wrong.
function copyDatabase(db: Database, dataDir: string, from: string, at: Date): string {
  const folder = join(dataDir, "backups");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700); // one made earlier too
  const path = join(folder, `folio-${from}-${stamp(at)}.db`);
  closeSync(openSync(path, "wx", 0o600));
  try {
    db.query("VACUUM INTO ?").run(path);
  } catch (err) {
    unlinkSync(path);
    throw err;
  }
  return path;
}

// Moves the checkout to `commit` (a fast-forward on a branch, checkout --detach when detached) and
// installs its dependencies. Null when that worked; otherwise the checkout is moved back to where it
// was, the old dependencies are installed again, and the answer says what failed.
async function moveTo(dir: string, git: Git, commit: string, bun: string): Promise<string | null> {
  const old = await git("rev-parse", "HEAD");
  if (!old.ok) return `git rev-parse HEAD failed: ${old.err}`;
  const onBranch = (await git("symbolic-ref", "--quiet", "HEAD")).ok;
  const how = onBranch ? ["merge", "--ff-only", "--quiet"] : ["checkout", "--quiet", "--detach"];
  const moved = await git(...how, commit);
  let failure = moved.ok ? null : `git ${how.join(" ")} failed: ${moved.err}`;
  if (failure === null) {
    const installed = await install(dir, bun);
    failure = installed.ok ? null : `bun install --frozen-lockfile failed: ${installed.err}`;
  }
  if (failure === null) return null;
  const back = await git("reset", "--quiet", "--hard", old.out);
  if (!back.ok) return `${failure}; moving back to ${old.out} failed too: ${back.err}`;
  const reinstalled = await install(dir, bun);
  if (!reinstalled.ok) return `${failure}; moved back to ${old.out}, but installing its dependencies failed too: ${reinstalled.err}`;
  return `${failure}; moved back to ${old.out}`;
}

export type UpdateResult = { from: string; to: string; backup: string; restarting: boolean };

let installing = false; // this process; the lock file covers the others

// Whether the lock file's holder may have died: its pid is not running, it is older than any install
// takes, or it cannot be read (a holder writes it at once, so only an old unreadable one is stale). A
// lock naming this process is stale too: only applyUpdate takes the lock, and it lets one install run at
// a time in this process, so a lock found here with this pid was left by an earlier process given the
// same pid (a restart in a container is often pid 1 again).
function staleLock(path: string, now: number): boolean {
  let held: { pid?: unknown; startedAt?: unknown };
  try {
    held = JSON.parse(readFileSync(path, "utf8")) as typeof held;
  } catch {
    const file = statSync(path, { throwIfNoEntry: false }); // gone: released meanwhile
    return file === undefined || now - file.mtimeMs >= LOCK_STALE_MS;
  }
  if (typeof held.pid !== "number" || typeof held.startedAt !== "string") return true;
  if (!(now - Date.parse(held.startedAt) < LOCK_STALE_MS)) return true;
  if (held.pid === process.pid) return true;
  try {
    process.kill(held.pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH"; // EPERM: running, as another user
  }
}

// Takes <data>/update.lock, made with wx so only one process gets it; a stale one is removed and taken.
// The answer releases it, only if it is still this one.
function takeLock(dataDir: string): () => void {
  const path = join(dataDir, "update.lock");
  const mine = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      try {
        writeSync(fd, mine);
      } catch (err) {
        rmSync(path, { force: true }); // an empty lock would hold off installs until it went stale
        throw err;
      } finally {
        closeSync(fd);
      }
      return () => {
        let held: string | null = null;
        try {
          held = readFileSync(path, "utf8");
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; // ENOENT: already gone
        }
        if (held === mine) rmSync(path, { force: true });
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    if (!staleLock(path, Date.now())) break;
    rmSync(path, { force: true });
  }
  throw new UpdateError("update_running", "an update is already being installed (by the server or folio-admin)");
}

// Installs `version`, which must be the latest release stored. Refusals (another install running, a
// version that is not the latest, a failed preflight) change nothing and record nothing. After the
// database copy, the outcome is recorded; a failure throws update_failed, with the checkout back where
// it was and no restart. On success `restart(to)` is asked once and says whether the process restarts.
export async function applyUpdate(
  db: Database, cfg: Pick<Config, "dataDir">, opts: { dir: string; version: string; bun: string; restart: (to: string) => boolean },
): Promise<UpdateResult> {
  if (installing) throw new UpdateError("update_running", "an update is already being installed");
  installing = true;
  try {
    const release = takeLock(cfg.dataDir);
    try {
      return await installLatest(db, cfg, opts);
    } finally {
      release();
    }
  } finally {
    installing = false;
  }
}

async function installLatest(
  db: Database, cfg: Pick<Config, "dataDir">, opts: { dir: string; version: string; bun: string; restart: (to: string) => boolean },
): Promise<UpdateResult> {
  const latest = updateStatus(db, null).latest;
  if (latest === null || latest.version !== opts.version) {
    throw new UpdateError("version_mismatch", `${opts.version} is not the latest release seen (${latest?.version ?? "none yet"}); check for updates first`);
  }
  const check = await preflight(opts.dir, latest.tag);
  if (!check.ok) {
    // Already at the tag, there are no steps to take by hand.
    const advice = check.code === "already_current" ? "" : ` ${manualSteps(opts.dir, latest.tag)}`;
    throw new UpdateError(check.code, `${check.reason}.${advice}`);
  }

  const [from, to, at] = [versionIn(opts.dir), latest.version, new Date()];
  const fail = (error: string): never => {
    recordUpdate(db, { from, to, at, error });
    throw new UpdateError("update_failed", `${error}. TraceFolio stays at ${from}; nothing restarts.`);
  };
  let backup = "";
  try {
    backup = copyDatabase(db, cfg.dataDir, from, at);
  } catch (err) {
    fail(`copying the database failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const git = await gitIn(opts.dir);
  const failure = git === null ? "git is no longer on the PATH" : await moveTo(opts.dir, git, check.commit, opts.bun);
  if (failure !== null) fail(failure);
  recordUpdate(db, { from, to, at, error: null });
  return { from, to, backup, restarting: opts.restart(to) };
}
