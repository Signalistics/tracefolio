// Entry point: opens the database, serves the app port and the content port on loopback (a reverse
// proxy is what faces the network), keeps the data dir tidy, and checks for updates.
import type { Database } from "bun:sqlite";
import { SettingError, loadConfig, type Config } from "./config";
import { anyAdmin, issueLink, warmPasswordCheck, welcomeLink } from "./domain/accounts";
import { purgeTrash } from "./domain/artifacts";
import { purgeSignins } from "./domain/signins";
import { purgeSessions } from "./domain/storage";
import { checkIfDue } from "./domain/updates";
import { appHandler } from "./http/app";
import { closeRenderer } from "./export/render";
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

export type RunningServer = {
  db: Database;
  app: ReturnType<typeof Bun.serve>;
  content: ReturnType<typeof Bun.serve>;
  // Builtin mode with no admin yet: the link that makes the first one, new at every start (a new setup
  // link voids the older ones). Null otherwise. The caller shows it; this module never logs it.
  setupLink: string | null;
  stop: () => Promise<void>;
};

// The weekly update check: whether one is due is asked once at start and then every hour (updates.ts
// decides, and records a failed check). Anything else that goes wrong is logged, never thrown out of
// the timer. Checks run one after another. The returned stop aborts a check in flight and resolves
// once none is running, so none writes to a closed database.
function scheduleUpdateChecks(db: Database, cfg: Config): () => Promise<void> {
  const stopped = new AbortController();
  const fetchUntilStopped = ((input: string | URL | Request, init?: RequestInit) =>
    fetch(input, { ...init, signal: AbortSignal.any([stopped.signal, ...(init?.signal ? [init.signal] : [])]) })) as typeof fetch;
  let running: Promise<void> = Promise.resolve();
  const tick = () => {
    running = running.then(() => checkIfDue(db, cfg, new Date(), fetchUntilStopped)).catch((err) => console.error("update check failed:", err));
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

export function startServer(cfg: Config): RunningServer {
  // First, so the first sign-in for an unknown name costs what every later one does; if it cannot be
  // made, the server does not start.
  warmPasswordCheck();
  const db = openDb(cfg.dataDir);
  sweepTmp(cfg.dataDir, new Date(), HOUR_MS, isExportFile); // leftovers from a crash; no export outlives the process
  const purge = () => {
    const purges = [
      ["trash", () => purgeTrash(db, cfg, new Date())],
      ["sessions", () => purgeSessions(db, new Date())],
      ["sign-ins", () => purgeSignins(db, new Date())],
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

  const app = Bun.serve({
    hostname: "127.0.0.1",
    port: cfg.appPort,
    idleTimeout: MAX_IDLE_SECONDS,
    maxRequestBodySize: cfg.limits.videoBytes + BODY_SLACK_BYTES,
    fetch: appHandler(db, cfg),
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
  return {
    db,
    app,
    content,
    setupLink,
    // Stops taking requests at once, then ends the update check, closes Chrome, then the database. Safe
    // to call twice.
    stop: () => {
      if (stopping === null) {
        clearInterval(timer);
        const checksStopped = stopUpdateChecks();
        void app.stop(true);
        void content.stop(true);
        stopping = checksStopped.then(closeRenderer).finally(() => db.close());
      }
      return stopping;
    },
  };
}

function exitOnSignals(server: RunningServer): void {
  const onSignal = (signal: NodeJS.Signals) => {
    console.log(`folio stopping on ${signal}`);
    setTimeout(() => process.exit(1), STOP_GRACE_MS);
    server.stop().then(() => process.exit(0), (err) => {
      console.error("stop failed:", err);
      process.exit(1);
    });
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
