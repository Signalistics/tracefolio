import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataCall, exportToFile, publishPage, shareWith, UsageError } from "../src/cli/actions";
import { FolioApiError, FolioClient } from "../src/cli/client";
import { createAgentToken } from "../src/domain/tokens";
import { start, stop, type Running } from "./support/servers";

let r: Running;
let api: FolioClient;
let work: string;
let env: Record<string, string>;

beforeAll(async () => {
  r = await start();
  api = new FolioClient({ server: r.app, token: createAgentToken(r.srv.db, "actions-test", "bob") });
});
afterAll(() => stop(r));
beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "folio-actions-"));
  mkdirSync(join(work, "config"));
  env = { FOLIO_CONFIG: join(work, "config") };
});
afterEach(() => rm(work, { recursive: true, force: true }));

const page = (content = "<title>T</title><p>hi</p>"): string => {
  const path = join(work, "page.html");
  writeFileSync(path, content);
  return path;
};

async function published(): Promise<string> {
  const out = await publishPage(api, env, { page: page(), files: [], details: {} });
  if (out.kind !== "published") throw new Error("expected a publish");
  return out.id;
}

describe("publishPage", () => {
  test("creates, then republishes the same id as version 2", async () => {
    const p = page();
    const first = await publishPage(api, env, { page: p, files: [], details: {} });
    expect(first).toMatchObject({ kind: "published", version: 1 });
    const second = await publishPage(api, env, { page: p, files: [], details: {} });
    expect(second).toMatchObject({ kind: "published", version: 2, id: (first as { id: string }).id });
  });

  test("a stale base is a conflict that saves the live files beside the page", async () => {
    const p = page();
    await publishPage(api, env, { page: p, files: [], details: {} });
    await publishPage(api, env, { page: p, files: [], details: {} });
    const stale = await publishPage(api, env, { page: p, files: [], details: {}, base: 1 });
    if (stale.kind !== "conflict") throw new Error("expected a conflict");
    expect(stale.live).toBe(2);
    expect(stale.dir).toContain(".folio-live");
    expect(existsSync(join(stale.dir, "index.html"))).toBe(true);
  });

  test("--base without a known artifact is a usage error", async () => {
    await expect(publishPage(api, env, { page: page(), files: [], details: {}, base: 1 })).rejects.toBeInstanceOf(UsageError);
  });
});

describe("shareWith", () => {
  test("returns the grants, and rejects an unknown level", async () => {
    const id = await published();
    const grants = await shareWith(api, id, "user:carol", "view");
    expect(grants).toContainEqual({ principal: "user:carol", level: "view" });
    await expect(shareWith(api, id, "user:carol", "bogus")).rejects.toBeInstanceOf(UsageError);
    expect(await shareWith(api, id, "user:carol", "none")).not.toContainEqual({ principal: "user:carol", level: "view" });
  });
});

describe("dataCall", () => {
  test("set then get round-trips a document; a bad verb is a usage error", async () => {
    const id = await publishPage(api, env, { page: page(), files: [], details: { capabilities: { db: {} } } });
    if (id.kind !== "published") throw new Error("expected a publish");
    expect(await dataCall(api, id.id, "set", "tasks/t1", { doc: { a: 1 } })).toEqual({ done: "set tasks/t1" });
    expect(await dataCall(api, id.id, "get", "tasks/t1", {})).toEqual({ value: { id: "t1", exists: true, data: { a: 1 } } });
    await expect(dataCall(api, id.id, "nope", "tasks/t1", {})).rejects.toBeInstanceOf(UsageError);
  });
});

describe("exportToFile", () => {
  test("refuses an existing path without force, and writes with it", async () => {
    const id = await published();
    const out = join(work, "out.html");
    writeFileSync(out, "old");
    const err = await exportToFile(api, id, "html", { out, force: false }).catch((e) => e);
    expect(err).toBeInstanceOf(FolioApiError);
    expect(err.code).toBe("exists");
    expect(await exportToFile(api, id, "html", { out, force: true })).toEqual({ path: out });
  });
});
