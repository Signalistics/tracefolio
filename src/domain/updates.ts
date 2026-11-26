// Domain rule: update checks. Owns the `update_state` row and `update_dismissals`: which release is the
// latest (asked of one URL, a GitHub-shaped "latest release" endpoint), when the weekly check is due,
// whether a version is newer than the one running, and which admin has dismissed which version. Who
// is an admin is accounts.ts's; installing is selfupdate.ts's, which records its outcome here.
import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config";
import { isObject } from "./values";

// `version` is X.Y.Z; `tag` is the release's tag exactly as it gave it ("v0.3.0" or "0.3.0"), the one
// an install fetches, never rebuilt from the version.
export type Release = { version: string; tag: string; url: string; publishedAt: string | null; notes: string };

// Where the install stands, decided once, here (updateStatus), so the pages, the notice and folio-admin
// only put it into words. In this order, the first that holds:
// - restart_needed: an install succeeded and this process still runs the older code (installedVersion);
// - install_failed: the last install failed, and the version it tried is still newer than the one running;
// - available: the latest release is newer than the code on disk;
// - up_to_date: a release is known and it is not newer;
// - no_releases: the last good check found none; not_checked: no check has got an answer yet.
export type UpdateState = "restart_needed" | "install_failed" | "available" | "up_to_date" | "no_releases" | "not_checked";

export type UpdateStatus = {
  current: string; // the version this process runs
  latest: Release | null;
  state: UpdateState;
  // Whether Update is offered (and the notice shown): the latest is newer than the code on disk, which is
  // installedVersion while a restart is needed, else current. True in state available; in install_failed
  // while the release is still on offer; and in restart_needed when a release newer than the installed one is out.
  available: boolean;
  dismissed: boolean; // the viewer dismissed the latest version
  checksEnabled: boolean;
  lastCheckedAt: string | null; // the last check that got an answer
  lastAttemptAt: string | null;
  lastError: string | null; // why the last check failed; null once one succeeds
  installedVersion: string | null; // installed by an update and waiting for a restart
  // The last install's failure while it still matters (its version is newer than the one running): the
  // reason for install_failed, or a later install's failure while an earlier one waits for a restart.
  failure: { to: string; error: string } | null;
  lastUpdate: { from: string | null; to: string | null; at: string; error: string | null } | null;
};

// Why an install was refused before anything moved (selfupdate.ts's preflight).
export type InstallRefusal = "not_git" | "no_git" | "no_origin" | "local_changes" | "already_current" | "not_fast_forward" | "tag_missing" | "fetch_failed";

export type UpdateErrorCode = "bad_release_tag" | "check_failed" | "update_running" | "version_mismatch" | "update_failed" | InstallRefusal;

// `status` is the HTTP status the release server answered, when a check failed on one.
export class UpdateError extends Error {
  constructor(readonly code: UpdateErrorCode, message: string, readonly status: number | null = null) {
    super(message);
    this.name = "UpdateError";
  }
}

const HOUR_MS = 60 * 60 * 1000;
const CHECK_EVERY_MS = 7 * 24 * HOUR_MS;
const RETRY_AFTER_MS = 24 * HOUR_MS; // after a failed check
export const CHECK_TIMEOUT_MS = 10_000;
const MAX_NOTES = 4000; // characters (code points)
// The only headers the check sets: nothing about the install, no token.
const REQUEST_HEADERS = { Accept: "application/vnd.github+json", "User-Agent": "TraceFolio" };
// vX.Y.Z or X.Y.Z, each part a non-negative integer without leading zeros.
const VERSION = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

// Anything that is not exactly a version is refused, never read as the nearest one.
export function parseVersion(tag: string): [number, number, number] {
  const m = VERSION.exec(tag);
  const parts = m === null ? [] : [Number(m[1]), Number(m[2]), Number(m[3])];
  if (parts.length !== 3 || !parts.every(Number.isSafeInteger)) {
    throw new UpdateError("bad_release_tag", `a release tag is vX.Y.Z or X.Y.Z, got ${JSON.stringify(tag)}`);
  }
  return parts as [number, number, number];
}

// The stored and shown form of a version: X.Y.Z, without the v.
const versionOf = (tag: string): string => parseVersion(tag).join(".");

// Below zero when a is older than b, zero when they are the same version, above zero when a is newer.
export function compareVersions(a: string, b: string): number {
  const [x, y] = [parseVersion(a), parseVersion(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
}

let runningVersion: string | null = null;

// The version in `dir`'s package.json, as X.Y.Z.
export function versionIn(dir: string): string {
  return versionOf((JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version: string }).version);
}

// The folder holding src/server.ts: the checkout this code runs from, which an install moves.
export function installDir(): string {
  return join(import.meta.dir, "..", "..");
}

// The version this process runs: package.json's, read once, so an install that moves the files
// underneath a running server does not change what it says it runs.
export function currentVersion(): string {
  runningVersion ??= versionIn(installDir());
  return runningVersion;
}

const describeError = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// The answer as a release. A page link that is not http(s) is refused, since the pages offer it as a link.
// A publish date that is not a readable date is dropped: it is optional, and the pages format it.
function releaseFrom(body: unknown, url: string): Release {
  const notRelease = () => new UpdateError("check_failed", `${url} did not answer with a release`);
  if (!isObject(body) || typeof body.tag_name !== "string" || typeof body.html_url !== "string") throw notRelease();
  const { published_at: publishedAt, body: notes } = body;
  if (!(publishedAt === null || publishedAt === undefined || typeof publishedAt === "string")) throw notRelease();
  if (!(notes === null || notes === undefined || typeof notes === "string")) throw notRelease();
  if (!URL.canParse(body.html_url) || !["http:", "https:"].includes(new URL(body.html_url).protocol)) throw notRelease();
  return {
    version: versionOf(body.tag_name),
    tag: body.tag_name,
    url: body.html_url,
    publishedAt: typeof publishedAt === "string" && !Number.isNaN(Date.parse(publishedAt)) ? publishedAt : null,
    notes: Array.from(notes ?? "").slice(0, MAX_NOTES).join(""),
  };
}

// The latest release the URL names, or null when it answers 404 (no release yet). Any other failure
// (unreachable, a timeout, another status, an answer that is not a release) is an UpdateError.
// `cancel` ends the request early, as the timeout does.
export async function fetchLatest(url: string, fetchImpl: typeof fetch = fetch, cancel?: AbortSignal): Promise<Release | null> {
  let res: Response;
  let body: unknown;
  const timeout = AbortSignal.timeout(CHECK_TIMEOUT_MS);
  try {
    res = await fetchImpl(url, { method: "GET", headers: REQUEST_HEADERS, signal: cancel ? AbortSignal.any([timeout, cancel]) : timeout });
    if (res.status === 404) return null;
    if (!res.ok) throw new UpdateError("check_failed", `${url} answered HTTP ${res.status}`, res.status);
    body = await res.json();
  } catch (err) {
    if (err instanceof UpdateError) throw err;
    throw new UpdateError("check_failed", `could not get the latest release from ${url}: ${describeError(err)}`);
  }
  return releaseFrom(body, url);
}

type StateRow = {
  checks_enabled: number; last_attempt_at: string | null; last_checked_at: string | null; latest_version: string | null; latest_tag: string | null;
  latest_url: string | null; latest_published_at: string | null; latest_notes: string | null; last_error: string | null;
  no_releases: number; last_update_from: string | null; last_update_to: string | null; last_update_at: string | null;
  last_update_error: string | null; installed_version: string | null;
};

const stateRow = (db: Database): StateRow => db.query("SELECT * FROM update_state WHERE id = 1").get() as StateRow;

function dismissedVersion(db: Database, name: string): string | null {
  return (db.query("SELECT version FROM update_dismissals WHERE name = ?").get(name) as { version: string } | null)?.version ?? null;
}

// The install's update state, as `viewerName` sees it (whether they dismissed the latest version);
// null for no one in particular. The one place `state` and `available` are decided (see UpdateState).
export function updateStatus(db: Database, viewerName: string | null): UpdateStatus {
  const row = stateRow(db);
  const current = currentVersion();
  const latest: Release | null = row.latest_version === null ? null : {
    version: row.latest_version, tag: row.latest_tag!, url: row.latest_url!, publishedAt: row.latest_published_at, notes: row.latest_notes ?? "",
  };
  // A failure stops mattering once the running version has caught up with it (updated by hand, say).
  const failure = row.last_update_error !== null && row.last_update_to !== null && compareVersions(row.last_update_to, current) > 0
    ? { to: row.last_update_to, error: row.last_update_error }
    : null;
  // The code on disk: an installed update waiting for a restart is not offered again, a newer one is.
  const onDisk = row.installed_version ?? current;
  const available = latest !== null && compareVersions(latest.version, onDisk) > 0;
  const state: UpdateState = row.installed_version !== null ? "restart_needed"
    : failure !== null ? "install_failed"
    : available ? "available"
    : latest !== null ? "up_to_date"
    : row.no_releases === 1 ? "no_releases"
    : "not_checked";
  return {
    current,
    latest,
    state,
    available,
    dismissed: latest !== null && viewerName !== null && dismissedVersion(db, viewerName) === latest.version,
    checksEnabled: row.checks_enabled === 1,
    lastCheckedAt: row.last_checked_at,
    lastAttemptAt: row.last_attempt_at,
    lastError: row.last_error,
    installedVersion: row.installed_version,
    failure,
    lastUpdate: row.last_update_at === null ? null : {
      from: row.last_update_from, to: row.last_update_to, at: row.last_update_at, error: row.last_update_error,
    },
  };
}

// One check: the attempt is recorded with what it found or why it failed. What was last seen stays
// when a check fails. A check cut short by `cancel` (the server stopping) records nothing, so it
// neither counts as a failure nor delays the next try. Only a failed check is caught; anything else
// is a bug and is thrown on.
async function check(db: Database, cfg: Pick<Config, "updateUrl">, now: Date, fetchImpl: typeof fetch, cancel?: AbortSignal): Promise<void> {
  const at = now.toISOString();
  let latest: Release | null;
  try {
    latest = await fetchLatest(cfg.updateUrl, fetchImpl, cancel);
  } catch (err) {
    if (!(err instanceof UpdateError)) throw err;
    if (cancel?.aborted) return;
    db.query("UPDATE update_state SET last_attempt_at = ?, last_error = ? WHERE id = 1").run(at, err.message);
    return;
  }
  db.query(`UPDATE update_state SET last_attempt_at = ?, last_checked_at = ?, last_error = NULL, no_releases = ?, latest_version = ?,
    latest_tag = ?, latest_url = ?, latest_published_at = ?, latest_notes = ? WHERE id = 1`).run(
    at, at, latest === null ? 1 : 0, latest?.version ?? null, latest?.tag ?? null, latest?.url ?? null, latest?.publishedAt ?? null,
    latest?.notes ?? null,
  );
}

// A check asked for by an admin: it runs even when the weekly checks are off.
export async function checkNow(db: Database, cfg: Pick<Config, "updateUrl">, fetchImpl: typeof fetch = fetch): Promise<UpdateStatus> {
  await check(db, cfg, new Date(), fetchImpl);
  return updateStatus(db, null);
}

// The scheduler's call: a check when checks are on, the last good one is a week old (or there was
// none), and the last attempt is a day old (so a failing server is asked at most once a day).
// `cancel` is the server stopping: it ends a check in flight, which then records nothing.
export async function checkIfDue(
  db: Database, cfg: Pick<Config, "updateUrl">, now: Date, fetchImpl: typeof fetch = fetch, cancel?: AbortSignal,
): Promise<void> {
  const row = stateRow(db);
  const olderThan = (at: string | null, ms: number) => at === null || now.getTime() - Date.parse(at) >= ms;
  if (row.checks_enabled !== 1 || !olderThan(row.last_checked_at, CHECK_EVERY_MS) || !olderThan(row.last_attempt_at, RETRY_AFTER_MS)) return;
  await check(db, cfg, now, fetchImpl, cancel);
}

// The outcome of an install: the versions it moved from and to, when, and why it failed (null when it
// did not). One that did not fail leaves `to` on disk, newer than the code running until a restart; one
// that failed leaves the checkout as it was, so an earlier install still waiting for a restart stays.
export function recordUpdate(db: Database, outcome: { from: string; to: string; at: Date; error: string | null }): void {
  db.query(`UPDATE update_state SET last_update_from = ?, last_update_to = ?, last_update_at = ?, last_update_error = ?,
    installed_version = CASE WHEN ? IS NULL THEN ? ELSE installed_version END WHERE id = 1`).run(
    outcome.from, outcome.to, outcome.at.toISOString(), outcome.error, outcome.error, outcome.to,
  );
}

// A process that has just started runs the code on disk: no installed update waits for a restart.
export function clearInstalledVersion(db: Database): void {
  db.query("UPDATE update_state SET installed_version = NULL WHERE id = 1").run();
}

export function setChecksEnabled(db: Database, on: boolean): void {
  db.query("UPDATE update_state SET checks_enabled = ? WHERE id = 1").run(on ? 1 : 0);
}

// An admin no longer wants the notice for this version; a newer one shows again.
export function dismiss(db: Database, name: string, version: string): void {
  db.query("INSERT INTO update_dismissals (name, version) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET version = excluded.version")
    .run(name, versionOf(version));
}

export type UpdateNotice = { version: string; current: string; url: string };

// The notice an admin sees: the latest version (and the one running) when it is offered (`available`,
// decided in updateStatus) and they have not dismissed it. Whether the viewer is an admin is the caller's question (accounts.ts).
export function noticeFor(db: Database, viewerName: string): UpdateNotice | null {
  const status = updateStatus(db, viewerName);
  return status.available && !status.dismissed ? { version: status.latest!.version, current: status.current, url: status.latest!.url } : null;
}
