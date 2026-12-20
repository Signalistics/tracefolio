// Entry point: opens the database, serves the app port and the content port on loopback (a reverse
// proxy is what faces the network), keeps the data dir tidy, makes gallery thumbnails in the
// background, checks for updates, and restarts after installing one when systemd will start it again.
import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SettingError, loadConfig, type Config } from "./config";
import { anyAdmin, issueLink, warmPasswordCheck, welcomeLink } from "./domain/accounts";
import { purgeTrash } from "./domain/artifacts";
import { failUnfinished, stopAnswers } from "./domain/comments/answers";
import { createRoomHub } from "./domain/room/hub";
import { rebuildSearchIndex } from "./domain/search";
import { purgeSignins } from "./domain/signins";
import { purgeSessions } from "./domain/storage";
import { startTranscoder, type VideoTranscoder } from "./domain/transcode";
import { checkIfDue, clearInstalledVersion, currentVersion } from "./domain/updates";
import { purgeUploads } from "./domain/uploads";
import { startWebhooks, type WebhookWorker } from "./domain/webhooks/worker";
import { appHandler } from "./http/app";
import { roomWebSocket } from "./http/room";
import { closeRenderer } from "./export/render";
import { startThumbnails, type ThumbnailMaker } from "./export/thumbnail";
import { ffmpegPath } from "./domain/video";
import { isExportFile } from "./export/spool";
import { contentHandler } from "./http/content";
import { sweepTmp } from "./store/blobs";
import { openDb } from "./store/db";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_IDLE_SECONDS = 255; // Bun's ceiling; a large upload or a slow video client may sit quiet a while
const BODY_SLACK_BYTES = 64 * 2 ** 20; // multipart framing and the other parts, on top of the biggest file
const STOP_GRACE_MS = 5_000; // a clean stop takes far less; past this the process just exits
const RESTART_AFTER_MS = 1_000; // lets the answer to the install go out before the stop closes connections
const RESTART_EXIT_CODE = 75; // not 0, so systemd's Restart=on-failure starts the updated code

export type RunningServer = {
  db: Database;
  app: ReturnType<typeof Bun.serve>;
  content: ReturnType<typeof Bun.serve>;
  // Builtin mode with no admin yet: the link that makes the first one, new at every start (a new setup
  // link voids the older ones). Null otherwise. The caller shows it; this module never logs it.
  setupLink: string | null;
  thumbnails: ThumbnailMaker;
  webhooks: WebhookWorker;
  transcoder: VideoTranscoder;
  stop: () => Promise<void>;
};

// The weekly update check: whether one is due is asked once at start and then every hour (updates.ts
// decides, and records a failed check). Anything else that goes wrong is logged, never thrown out of
// the timer. Checks run one after another. The returned stop cancels a check in flight (which then
// records nothing) and resolves once none is running, so none writes to a closed database.
function scheduleUpdateChecks(db: Database, cfg: Config): () => Promise<void> {
  const stopped = new AbortController();
  let running: Promise<void> = Promise.resolve();
  const tick = () => {
    running = running.then(() => checkIfDue(db, cfg, new Date(), fetch, stopped.signal)).catch((err) => console.error("update check failed:", err));
  };
  tick();
  const timer = setInterval(tick, HOUR_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    stopped.abort();
    return running;
  };
}

// Whether process `ppid`'s name, as `procRoot` (Linux's /proc) gives it, is systemd. Anything that cannot
// be read (another system, a hidden /proc) is not systemd.
export function parentIsSystemd(procRoot = "/proc", ppid = process.ppid): boolean {
  try {
    return readFileSync(join(procRoot, String(ppid), "comm"), "utf8").trim() === "systemd";
  } catch {
    return false;
  }
}

// What stopping and restarting touch of the process, so a test can stand in for it.
export type ProcessHooks = {
  env: Record<string, string | undefined>;
  parentIsSystemd: () => boolean;
  log: (line: string) => void;
  exit: (code: number) => void;
  later: (run: () => void, ms: number) => void;
};
const realProcess: ProcessHooks = {
  env: process.env,
  parentIsSystemd: () => parentIsSystemd(),
  log: (line) => console.log(line),
  exit: (code) => process.exit(code),
  later: (run, ms) => void setTimeout(run, ms),
};

// The normal stop, then exit with `code`; a stop that takes too long exits 1.
function stopAndExit(server: Pick<RunningServer, "stop">, code: number, hooks: ProcessHooks = realProcess): void {
  hooks.later(() => hooks.exit(1), STOP_GRACE_MS);
  server.stop().then(() => hooks.exit(code), (err) => {
    console.error("stop failed:", err);
    hooks.exit(1);
  });
}

// Asked after an install. Started by systemd itself (INVOCATION_ID is set and the parent process is
// systemd, not a shell or another supervisor that inherited the variable), the process says why, stops
// as usual once the answer has gone out, and exits 75 so the unit's Restart=on-failure starts it again:
// true. Otherwise it cannot know it will be started again: false, and updates.ts's installed version
// (set by the install) stays until the next start.
export function restartForUpdate(server: Pick<RunningServer, "stop">, hooks: ProcessHooks = realProcess): (to: string) => boolean {
  return (to) => {
    if (hooks.env.INVOCATION_ID === undefined || !hooks.parentIsSystemd()) return false;
    hooks.log(`folio restarting to finish the update to ${to}`);
    hooks.later(() => stopAndExit(server, RESTART_EXIT_CODE, hooks), RESTART_AFTER_MS);
    return true;
  };
}

export function startServer(cfg: Config): RunningServer {
  // First, so the first sign-in for an unknown name costs what every later one does; if it cannot be
  // made, the server does not start.
  warmPasswordCheck();
  // Read now, before anything can move the files: a folio-admin install made before the first page load
  // must not make this process report the version on disk instead of the one it runs.
  currentVersion();
  const db = openDb(cfg.dataDir);
  try {
    const ftsCount = (db.query("SELECT count(*) AS n FROM artifact_fts").get() as { n: number }).n;
    const artCount = (db.query("SELECT count(*) AS n FROM artifacts WHERE deleted_at IS NULL").get() as { n: number }).n;
    if (ftsCount === 0 && artCount > 0) rebuildSearchIndex(db, cfg);
  } catch {
    // Best-effort initial backfill; writes keep the index current going forward.
  }
  clearInstalledVersion(db); // this process runs the code on disk
  failUnfinished(db); // a model's answer the last process left running will never finish
  sweepTmp(cfg.dataDir, new Date(), HOUR_MS, isExportFile); // leftovers from a crash; no export outlives the process
  const purge = () => {
    const purges = [
      ["trash", () => purgeTrash(db, cfg, new Date())],
      ["sessions", () => purgeSessions(db, new Date())],
      ["sign-ins", () => purgeSignins(db, new Date())],
      ["uploads", () => purgeUploads(db, cfg, new Date())],
    ] as const;
    for (const [what, run] of purges) {
      try {
        run();
      } catch (err) {
        console.error(`${what} purge failed:`, err);
      }
    }
  };
  purge();
  const timer = setInterval(purge, DAY_MS);
  timer.unref();

  const thumbnails = startThumbnails(db, cfg);
  const webhooks = startWebhooks(db, cfg);
  const transcoder = startTranscoder(db, cfg);
  const rooms = createRoomHub(db, cfg);

  const app = Bun.serve({
    hostname: "127.0.0.1",
    port: cfg.appPort,
    idleTimeout: MAX_IDLE_SECONDS,
    maxRequestBodySize: cfg.limits.videoBytes + BODY_SLACK_BYTES,
    fetch: appHandler(db, cfg, (to) => restart(to), thumbnails, transcoder),
    websocket: roomWebSocket(rooms),
  });
  const content = Bun.serve({
    hostname: "127.0.0.1",
    port: cfg.contentPort,
    idleTimeout: MAX_IDLE_SECONDS,
    fetch: contentHandler(db, cfg),
  });

  const stopUpdateChecks = scheduleUpdateChecks(db, cfg);

  const setupLink = cfg.auth === "builtin" && !anyAdmin(db) ? welcomeLink(cfg.publicAppOrigin, issueLink(db, "setup", null, new Date())) : null;

  let stopping: Promise<void> | null = null;
  const server: RunningServer = {
    db,
    app,
    content,
    setupLink,
    thumbnails,
    webhooks,
    transcoder,
    // Stops taking requests at once, then ends the update check, ends every model answer still running
    // (each saved as failed, with what had arrived), and closes Chrome as the thumbnail maker stops, so a
    // render in progress ends at once (and records nothing); then the database. Safe to call twice.
    stop: () => {
      if (stopping === null) {
        clearInterval(timer);
        rooms.stop();
        const checksStopped = stopUpdateChecks();
        void app.stop(true);
        void content.stop(true);
        stopping = Promise.all([checksStopped, stopAnswers(db), thumbnails.stop(), webhooks.stop(), transcoder.stop(), closeRenderer()]).then(() => undefined).finally(() => db.close());
      }
      return stopping;
    },
  };
  const restart = restartForUpdate(server);
  return server;
}

function exitOnSignals(server: RunningServer): void {
  const onSignal = (signal: NodeJS.Signals) => {
    console.log(`folio stopping on ${signal}`);
    stopAndExit(server, 0);
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
}

// The settings, or on a bad one its message alone and exit 1: the person starting the server needs the
// setting's name, not a stack. Any other error is a bug and is thrown on, stack and all.
function settingsOrExit(): Config {
  try {
    return loadConfig(process.env);
  } catch (err) {
    if (!(err instanceof SettingError)) throw err;
    console.error(`folio: ${err.message}`);
    process.exit(1);
  }
}

if (import.meta.main) {
  const cfg = settingsOrExit();
  const server = startServer(cfg);
  exitOnSignals(server);
  console.log(`folio data directory: ${cfg.dataDir}`);
  console.log(`folio auth: ${cfg.auth}`);
  console.log(`folio app: ${cfg.publicAppOrigin}`);
  console.log(`folio content: ${cfg.publicContentOrigin}`);
  console.log(`folio chrome: ${cfg.chromePath ?? "exports off"}`);
  const ffmpeg = ffmpegPath();
  console.log(ffmpeg === null ? "folio video conversion off (no ffmpeg on PATH)" : `folio video conversion: ${ffmpeg}`);
  if (server.setupLink !== null) console.log(`Set up TraceFolio: ${server.setupLink}`);
}
