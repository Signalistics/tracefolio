// Test support, run as its own process by tests/signin.test.ts so the accounts module starts with no
// dummy hash made (in the test runner, earlier tests have already made it). Counts the calls to
// Bun.password.hash and prints one JSON line of what it saw. Modes:
//   started: start a builtin server, then sign in an unknown name over HTTP.
//   cold:    no server; check an unknown name's password straight away (the probe's control).
//   retry:   the first dummy hash fails; check an unknown name twice.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../src/config";
import { checkPassword } from "../../src/domain/accounts";
import { startServer } from "../../src/server";
import { openDb } from "../../src/store/db";

const mode = process.argv[2];
const dir = mkdtempSync(join(tmpdir(), "folio-probe-"));
const realHash = Bun.password.hash.bind(Bun.password);
let hashCalls = 0;
let failNext = mode === "retry";
Bun.password.hash = ((...args: Parameters<typeof Bun.password.hash>) => {
  hashCalls++;
  if (failNext) {
    failNext = false;
    return Promise.reject(new Error("probe: hash failed"));
  }
  return realHash(...args);
}) as typeof Bun.password.hash;

const outcome = (p: Promise<unknown>) => p.then((v) => (v === null ? "null" : "value"), () => "rejected");

try {
  if (mode === "started") {
    const cfg = loadConfig({ FOLIO_AUTH: "builtin", FOLIO_DATA: dir, FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_APP_PORT: "0", FOLIO_CONTENT_PORT: "0",
      FOLIO_UPDATE_URL: "http://127.0.0.1:9/releases/latest", // nothing answers: the check at start stays home
    });
    const srv = startServer(cfg);
    const res = await fetch(`http://127.0.0.1:${srv.app.port}/api/signin`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "nobody-at-all", password: "correct horse battery" }),
    });
    console.log(JSON.stringify({ status: res.status, hashCalls }));
    await srv.stop();
  } else if (mode === "cold" || mode === "retry") {
    const db = openDb(dir);
    const first = await outcome(checkPassword(db, "nobody-at-all", "correct horse battery"));
    const second = mode === "retry" ? await outcome(checkPassword(db, "nobody-at-all", "correct horse battery")) : null;
    console.log(JSON.stringify({ first, second, hashCalls }));
    db.close();
  } else {
    throw new Error(`unknown mode ${JSON.stringify(mode)}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
