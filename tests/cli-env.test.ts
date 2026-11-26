// The CLI lets FOLIO_SERVER and FOLIO_TOKEN in its environment override its config file, so a test
// that spawns it must hand it an environment with every FOLIO_* name removed (tests/support/cli-env.ts).
// These tests prove that a developer's own FOLIO_SERVER and FOLIO_TOKEN never reach the spawned CLI.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliEnv, withoutFolioNames } from "./support/cli-env";

const CLI = join(import.meta.dir, "../src/cli/folio.ts");

type Seen = { authorization: string | null };
let dir: string;
let configured: ReturnType<typeof Bun.serve>; // the server the config file names
let stray: ReturnType<typeof Bun.serve>; // the server a developer's own environment names
let seenConfigured: Seen[];
let seenStray: Seen[];
const saved: Record<string, string | undefined> = {};

const stub = (seen: Seen[]) =>
  Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      seen.push({ authorization: req.headers.get("authorization") });
      return Response.json({ items: [], next: null });
    },
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "folio-cli-env-"));
  seenConfigured = [];
  seenStray = [];
  configured = stub(seenConfigured);
  stray = stub(seenStray);
  writeFileSync(join(dir, "cli.json"), JSON.stringify({ server: `http://127.0.0.1:${configured.port}`, token: "folio_configured" }));
  for (const name of ["FOLIO_SERVER", "FOLIO_TOKEN"]) saved[name] = process.env[name];
  process.env.FOLIO_SERVER = `http://127.0.0.1:${stray.port}`;
  process.env.FOLIO_TOKEN = "folio_stray";
});

afterEach(async () => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await configured.stop(true);
  await stray.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

async function folioList(env: Record<string, string>): Promise<number> {
  const proc = Bun.spawn(["bun", CLI, "list"], { cwd: dir, stdout: "pipe", stderr: "pipe", env });
  await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return await proc.exited;
}

describe("the environment a spawned CLI gets", () => {
  test("a FOLIO_SERVER and FOLIO_TOKEN in the parent environment are ignored: the config file decides", async () => {
    expect(await folioList(cliEnv(dir))).toBe(0);
    expect(seenStray).toEqual([]);
    expect(seenConfigured.length).toBeGreaterThan(0);
    expect(seenConfigured.every((s) => s.authorization === "Bearer folio_configured")).toBe(true);
  });

  test("handing on the parent environment unchanged would let them through (the check above can fail)", async () => {
    expect(await folioList({ ...(process.env as Record<string, string>), FOLIO_CONFIG: dir })).toBe(0);
    expect(seenConfigured).toEqual([]);
    expect(seenStray.length).toBeGreaterThan(0);
  });

  test("every FOLIO_ name is dropped, the rest is kept, and the caller's own settings are added last", () => {
    const env = withoutFolioNames({ PATH: "/bin", HOME: "/x", FOLIO_SERVER: "s", FOLIO_ANYTHING: "a", NOT_FOLIO_X: "keep", EMPTY: undefined });
    expect(env).toEqual({ PATH: "/bin", HOME: "/x", NOT_FOLIO_X: "keep" });
    expect(cliEnv("/cfg", { FOLIO_SERVER: "http://x" })).toMatchObject({ FOLIO_CONFIG: "/cfg", FOLIO_SERVER: "http://x", PATH: process.env.PATH });
    expect(Object.keys(cliEnv("/cfg")).filter((n) => n.startsWith("FOLIO_"))).toEqual(["FOLIO_CONFIG"]);
  });
});
