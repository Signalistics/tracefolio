import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/admin";
import { redeemLink } from "../src/domain/accounts";
import { checkToken } from "../src/domain/tokens";
import { openDb } from "../src/store/db";
import { fakeProvider, MODEL_IDS } from "./support/fake-provider";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-admin-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function adminWith(env: Record<string, string>, argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { FOLIO_DATA: dir, FOLIO_PUBLIC_APP_ORIGIN: "https://folio.example.org", FOLIO_PUBLIC_CONTENT_ORIGIN: "https://content.example.org", FOLIO_TRUST_PROXY: "1", ...env }, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out, err };
}
const admin = (...argv: string[]) => adminWith({}, argv);

describe("folio-admin", () => {
  test("token create prints the raw token once, list never does, revoke removes it", async () => {
    const created = await admin("token", "create", "bot", "--for", "frank");
    expect(created.code).toBe(0);
    const token = created.out[0]!;
    expect(token).toMatch(/^folio_/);
    expect(created.out).toEqual([token]);
    expect(created.err.join("\n")).toContain("will not be shown again");
    expect(created.err.join("\n")).not.toContain(token);

    const listed = await admin("token", "list");
    expect(listed.code).toBe(0);
    expect(listed.out.join("\n")).toContain("bot");
    expect(listed.out.join("\n")).not.toContain(token);

    const db = openDb(dir);
    expect(checkToken(db, token)).toEqual({ name: "bot", actsFor: "frank" });
    db.close();

    expect((await admin("token", "revoke", "bot")).code).toBe(0);
    expect((await admin("token", "revoke", "bot")).code).toBe(1);
  });

  test("create names its user; duplicate and bad names fail with 1", async () => {
    expect((await admin("token", "create", "a", "--for", "erin")).code).toBe(0);
    expect((await admin("token", "list")).out[0]).toContain("acts for erin");
    expect((await admin("token", "create", "a", "--for", "erin")).code).toBe(1);
    expect((await admin("token", "create", "Bad Name", "--for", "erin")).code).toBe(1);
  });

  test("create without --for is a usage error that touches nothing", async () => {
    const r = await admin("token", "create", "a");
    expect(r.code).toBe(2);
    expect(r.err.join("\n")).toContain("--for");
    expect((await admin("token", "list")).out).toEqual([]);
  });

  test("admin keeps the instance's own secrets in its data folder", async () => {
    expect((await admin("token", "list")).code).toBe(0);
    expect(existsSync(join(dir, "token-secret"))).toBe(true);
    expect(existsSync(join(dir, "id-secret"))).toBe(true);
  });

  test("user add prints an invite link that redeems once; user list shows the role", async () => {
    const added = await admin("user", "add", "bob", "--admin");
    expect(added.code).toBe(0);
    expect(added.out).toHaveLength(1);
    const link = added.out[0]!;
    expect(link).toMatch(/^https:\/\/folio\.example\.org\/welcome#[A-Za-z0-9_-]{43}$/);
    const token = link.split("#")[1]!;
    expect(added.err.join("\n")).not.toContain(token);

    const listed = await admin("user", "list");
    expect(listed.code).toBe(0);
    expect(listed.out).toHaveLength(1);
    expect(listed.out[0]).toContain("bob");
    expect(listed.out[0]).toContain("admin");
    expect(listed.out.join("\n")).not.toContain(token);

    const db = openDb(dir);
    expect(redeemLink(db, token, "invite", new Date())).toEqual({ name: "bob" });
    db.close();
  });

  test("user reset prints a fresh link that voids the invite", async () => {
    const first = (await admin("user", "add", "bob")).out[0]!.split("#")[1]!;
    const reset = await admin("user", "reset", "bob");
    expect(reset.code).toBe(0);
    const second = reset.out[0]!.split("#")[1]!;
    const db = openDb(dir);
    expect(redeemLink(db, first, "invite", new Date())).toBeNull();
    expect(redeemLink(db, second, "reset", new Date())).toEqual({ name: "bob" });
    db.close();
    expect((await admin("user", "reset", "nobody")).code).toBe(1);
  });

  test("user disable, enable and role; the last admin is protected", async () => {
    await admin("user", "add", "bob", "--admin");
    await admin("user", "add", "carol");
    expect((await admin("user", "disable", "bob")).code).toBe(1);
    expect((await admin("user", "role", "bob", "member")).code).toBe(1);
    expect((await admin("user", "disable", "carol")).code).toBe(0);
    expect((await admin("user", "list")).out.find((l) => l.startsWith("carol"))).toContain("disabled");
    expect((await admin("user", "enable", "carol")).code).toBe(0);
    expect((await admin("user", "role", "carol", "admin")).code).toBe(0);
    expect((await admin("user", "role", "bob", "member")).code).toBe(0);
    expect((await admin("user", "list")).out.find((l) => l.startsWith("bob"))).toContain("member");
  });

  test("user add refuses a name that owns data unless --adopt", async () => {
    expect((await admin("token", "create", "bot", "--for", "dave")).code).toBe(0);
    const refused = await admin("user", "add", "dave");
    expect(refused.code).toBe(1);
    expect(refused.err.join("\n")).toContain("agent token");
    expect((await admin("user", "add", "dave", "--adopt")).code).toBe(0);
    expect((await admin("user", "add", "dave", "--adopt")).code).toBe(1); // taken
  });

  test("user usage errors exit 2", async () => {
    for (const argv of [["user"], ["user", "nope"], ["user", "add"], ["user", "add", "a", "b"], ["user", "add", "a", "--x"], ["user", "list", "x"], ["user", "disable"], ["user", "role", "a"], ["user", "role", "a", "boss"], ["user", "reset"]]) {
      expect((await admin(...argv)).code).toBe(2);
    }
  });

  test("a database at version 6 upgrades to accounts without touching its grants", async () => {
    const old = openDb(dir);
    old.run("DROP TABLE artifact_fts");
    old.run("DROP TABLE artifact_tags");
    old.run("DROP INDEX collections_parent");
    old.run("ALTER TABLE collections DROP COLUMN parent_id");
    old.run("DROP INDEX artifacts_collection");
    old.run("ALTER TABLE artifacts DROP COLUMN collection_id");
    old.run("DROP TABLE collection_grants");
    old.run("DROP TABLE collections");
    old.run("DROP TABLE asset_uploads");
    for (const column of ["original_sha", "transcode_status", "transcode_error", "fps"]) old.run(`ALTER TABLE assets DROP COLUMN ${column}`);
    old.run("DROP TABLE comments");
    old.run("DROP TABLE comment_threads");
    old.run("DROP TABLE comment_counters");
    old.run("DROP TABLE dictation_settings");
    old.run("DROP TABLE tts_settings");
    old.run("DROP TABLE capability_consents");
    old.run("DROP TABLE webhook_deliveries");
    old.run("DROP TABLE webhooks");
    for (const column of ["thumb_sha", "thumb_source", "thumb_failed_at", "thumb_failed_by", "thumb_error"]) old.run(`ALTER TABLE versions DROP COLUMN ${column}`);
    old.run("DROP TABLE model_roles");
    old.run("DROP TABLE model_providers");
    old.run("DROP TABLE update_dismissals");
    old.run("DROP TABLE update_state");
    old.run("ALTER TABLE agent_tokens DROP COLUMN revoked_at");
    old.run("DROP TABLE signins");
    old.run("DROP TABLE account_links");
    old.run("DROP TABLE accounts");
    old.run("PRAGMA user_version = 6");
    old.run("INSERT INTO artifacts (id, owner, title, current_version, created_at, updated_at) VALUES ('a', 'erin', 't', 1, 'x', 'x')");
    old.run("INSERT INTO grants (artifact_id, principal, level) VALUES ('a', 'user:frank', 'view')");
    old.close();

    const upgraded = openDb(dir);
    expect(upgraded.query("PRAGMA user_version").get()).toEqual({ user_version: 21 });
    expect(upgraded.query("SELECT artifact_id, principal, level FROM grants").all()).toEqual([{ artifact_id: "a", principal: "user:frank", level: "view" }]);
    expect(upgraded.query("SELECT count(*) AS n FROM accounts").get()).toEqual({ n: 0 });
    expect(upgraded.query("SELECT count(*) AS n FROM account_links").get()).toEqual({ n: 0 });
    upgraded.close();
  });

  test("usage errors exit 2", async () => {
    for (const argv of [[], ["nope"], ["token"], ["token", "create"], ["token", "create", "a", "--for"], ["token", "create", "a", "--x"], ["token", "revoke"], ["purge", "now"]]) {
      expect((await admin(...argv)).code).toBe(2);
    }
  });

  test("artifacts transfer moves everything a person owns, trash included, and prints the count", async () => {
    await admin("user", "add", "alice", "--admin");
    await admin("user", "add", "bob");
    const db = openDb(dir);
    try {
      const insert = db.query("INSERT INTO artifacts (id, owner, title, current_version, created_at, updated_at, deleted_at) VALUES (?, ?, 't', 1, 'x', 'x', ?)");
      insert.run("one", "alice", null);
      insert.run("two", "alice", "2026-11-01T00:00:00.000Z");
      insert.run("hers", "carol", null);
      db.run("INSERT INTO grants (artifact_id, principal, level) VALUES ('one', 'user:bob', 'view'), ('one', 'group:team', 'view')");

      const moved = await admin("artifacts", "transfer", "alice", "bob");
      expect(moved.code).toBe(0);
      expect(moved.out).toEqual(["Moved 2 artifacts from alice to bob."]);
      const owners = db.query("SELECT id, owner, access_epoch FROM artifacts ORDER BY id").all();
      expect(owners).toEqual([
        { id: "hers", owner: "carol", access_epoch: 0 }, { id: "one", owner: "bob", access_epoch: 1 }, { id: "two", owner: "bob", access_epoch: 1 },
      ]);
      // bob owns it now, so his own grant on it goes; the rest stay.
      expect(db.query("SELECT principal FROM grants WHERE artifact_id = 'one'").all()).toEqual([{ principal: "group:team" }]);
      expect((await admin("artifacts", "transfer", "alice", "bob")).out).toEqual(["Moved 0 artifacts from alice to bob."]);
    } finally {
      db.close();
    }
  });

  test("artifacts transfer needs an account to receive them in builtin mode, but not behind a gateway", async () => {
    await admin("user", "add", "alice", "--admin");
    const db = openDb(dir);
    db.run("INSERT INTO artifacts (id, owner, title, current_version, created_at, updated_at) VALUES ('one', 'alice', 't', 1, 'x', 'x')");
    db.close();
    const refused = await admin("artifacts", "transfer", "alice", "bobb");
    expect(refused.code).toBe(1);
    expect(refused.err.join("\n")).toContain("bobb");
    expect((await admin("artifacts", "transfer", "alice", "alice")).code).toBe(1);
    expect((await admin("artifacts", "transfer", "alice", "Not A Name")).code).toBe(1);
    const gateway = { FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "gw-key" };
    expect((await adminWith(gateway, ["artifacts", "transfer", "alice", "dave"])).out).toEqual(["Moved 1 artifact from alice to dave."]);
  });

  test("artifacts transfer refuses a recipient that is not a stored name, in either mode: upper case is not someone else", async () => {
    await admin("user", "add", "alice", "--admin");
    await admin("user", "add", "bob");
    const db = openDb(dir);
    try {
      db.run("INSERT INTO artifacts (id, owner, title, current_version, created_at, updated_at) VALUES ('one', 'alice', 't', 1, 'x', 'x')");
      const gateway = { FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "gw-key" };
      for (const env of [{}, gateway]) {
        for (const to of ["Bob", "Alice"]) {
          const refused = await adminWith(env, ["artifacts", "transfer", "alice", to]);
          expect(refused.code).toBe(1);
          expect(refused.out).toEqual([]);
        }
      }
      expect(db.query("SELECT owner, access_epoch FROM artifacts").all()).toEqual([{ owner: "alice", access_epoch: 0 }]);
    } finally {
      db.close();
    }
  });

  test("artifacts usage errors exit 2", async () => {
    for (const argv of [["artifacts"], ["artifacts", "move"], ["artifacts", "transfer", "a"], ["artifacts", "transfer", "a", "b", "c"], ["artifacts", "transfer", "a", "--x"]]) {
      expect((await admin(...argv)).code).toBe(2);
    }
  });

  test("token revoke keeps the name: it cannot be made again", async () => {
    expect((await admin("token", "create", "cli", "--for", "alice")).code).toBe(0);
    expect((await admin("token", "revoke", "cli")).code).toBe(0);
    const again = await admin("token", "create", "cli", "--for", "bob");
    expect(again.code).toBe(1);
    expect(again.err.join("\n")).toContain("never reused");
  });

  test("every run first says on stderr which data folder and sign-in mode it works on; stdout stays clean", async () => {
    const listed = await admin("token", "list");
    expect(listed.code).toBe(0);
    expect(listed.err[0]).toBe(`data: ${dir}  auth: builtin`);
    expect(listed.out).toEqual([]);
    const created = await adminWith({ FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "gw-key" }, ["token", "create", "bot", "--for", "alice"]);
    expect(created.code).toBe(0);
    expect(created.err[0]).toBe(`data: ${dir}  auth: gateway`);
    expect(created.out).toHaveLength(1);
    expect(created.out[0]).toMatch(/^folio_/);
  });

  test("purge reports counts", async () => {
    const r = await admin("purge");
    expect(r.code).toBe(0);
    expect(r.out[0]).toBe("Purged 0 artifacts and 0 blobs.");
  });
});

describe("folio-admin models", () => {
  const fake = fakeProvider();
  const KEY = "sk-inst-0123456789abcdef-KEY1";
  let keyFile: string;
  beforeEach(async () => {
    fake.reset();
    keyFile = join(dir, "provider.key");
    await Bun.write(keyFile, `${KEY}\n`);
  });
  afterAll(() => fake.stop());

  const addLan = (...more: string[]) => admin("models", "add-provider", "lan", fake.url, "openai-chat", "--key-file", keyFile, ...more);

  test("add-provider reads the key from a file, asks the provider once for its models, and list shows it local with no key printed", async () => {
    const added = await addLan();
    expect(added.code).toBe(0);
    expect(fake.requests.filter((q) => q.path === "/models")).toHaveLength(1);
    expect(fake.requests.at(-1)!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(added.out.join("\n")).toContain("lan");
    const listed = await admin("models", "list");
    expect(listed.code).toBe(0);
    const line = listed.out.find((l) => l.startsWith("lan\t"))!;
    expect(line).toBe(`lan\topenai-chat\t${fake.url}\tremote: no\tkey: ending ${KEY.slice(-4)}\tmodels: ${MODEL_IDS.length} found, 0 typed`);
    for (const result of [added, listed]) expect([...result.out, ...result.err].join("\n")).not.toContain(KEY);
  });

  test("a provider with no key shows key: none; --model lists models the provider cannot", async () => {
    expect((await admin("models", "add-provider", "plain", fake.url, "openai-chat", "--model", "typed-a", "--model", "typed-b")).code).toBe(0);
    expect((await admin("models", "list")).out.find((l) => l.startsWith("plain\t"))).toBe(
      `plain\topenai-chat\t${fake.url}\tremote: no\tkey: none\tmodels: ${MODEL_IDS.length} found, 2 typed`,
    );
    const db = openDb(dir);
    const row = db.query("SELECT manual_models FROM model_providers WHERE name = 'plain'").get() as { manual_models: string };
    db.close();
    expect(JSON.parse(row.manual_models)).toEqual(["typed-a", "typed-b"]);
  });

  test("a provider that is down is saved all the same: the reason goes to stderr and the exit is 0", async () => {
    fake.setMode("html");
    const added = await addLan();
    expect(added.code).toBe(0);
    expect(added.err.join("\n")).toContain("lan");
    expect(added.err.join("\n")).toContain("models could not be listed");
    expect((await admin("models", "list")).out.some((l) => l.startsWith("lan\t"))).toBe(true);
  });

  test("the key can come from stdin, and never from argv", async () => {
    const proc = Bun.spawn(
      [process.execPath, join(import.meta.dir, "..", "src", "admin.ts"), "models", "add-provider", "piped", fake.url, "openai-chat", "--key-file", "-"],
      { stdin: new Response(`${KEY}\n`), stdout: "pipe", stderr: "pipe", env: { ...process.env, FOLIO_DATA: dir, FOLIO_PUBLIC_APP_ORIGIN: "https://folio.example.org", FOLIO_PUBLIC_CONTENT_ORIGIN: "https://content.example.org", FOLIO_TRUST_PROXY: "1" } },
    );
    expect(await proc.exited).toBe(0);
    expect(fake.requests.at(-1)!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect((await admin("models", "add-provider", "argv", fake.url, "openai-chat", "--key", KEY)).code).toBe(2);
  });

  test("a key file that is missing or holds no key is a failure that names the file and stores nothing", async () => {
    const missing = await admin("models", "add-provider", "x", fake.url, "openai-chat", "--key-file", join(dir, "absent"));
    expect(missing.code).toBe(1);
    expect(missing.err.join("\n")).toContain("absent");
    await Bun.write(keyFile, "two words\n");
    expect((await addLan()).code).toBe(1);
    await Bun.write(keyFile, `${KEY}\u200B\n`); // a zero-width space, which trimming leaves in place
    const invisible = await addLan();
    expect(invisible.code).toBe(1);
    expect(invisible.err.join("\n")).toContain("printable ASCII");
    expect((await admin("models", "list")).out.filter((l) => !l.startsWith("default "))).toEqual([]);
  });

  test("remove-provider takes it away by name; an unknown name fails", async () => {
    await addLan();
    expect((await admin("models", "remove-provider", "lan")).code).toBe(0);
    expect((await admin("models", "list")).out.some((l) => l.startsWith("lan\t"))).toBe(false);
    const again = await admin("models", "remove-provider", "lan");
    expect(again.code).toBe(1);
    expect(again.err.join("\n")).toContain("no provider named lan");
  });

  test("default-role sets the admin's default as provider/model:level, and --clear removes it; list shows the defaults", async () => {
    await addLan();
    expect((await admin("models", "default-role", "smol", "lan/model-one:low")).code).toBe(0);
    expect((await admin("models", "list")).out).toContain("default smol\tlan/model-one:low");
    expect((await admin("models", "list")).out).toContain("default think\tnone");
    expect((await admin("models", "default-role", "smol", "--clear")).code).toBe(0);
    expect((await admin("models", "list")).out).toContain("default smol\tnone");
    const unknownProvider = await admin("models", "default-role", "smol", "nothing/model-one");
    expect(unknownProvider.code).toBe(1);
    expect(unknownProvider.err.join("\n")).toContain("no provider named nothing");
    expect((await admin("models", "default-role", "nothing", "lan/model-one")).code).toBe(1);
  });

  test("usage errors exit 2 and touch nothing", async () => {
    for (const argv of [
      ["models"], ["models", "nothing"], ["models", "list", "extra"], ["models", "add-provider", "lan"], ["models", "add-provider", "lan", fake.url],
      ["models", "add-provider", "lan", fake.url, "openai-chat", "--key-file"], ["models", "add-provider", "lan", fake.url, "openai-chat", "--odd"],
      ["models", "remove-provider"], ["models", "default-role", "smol"], ["models", "default-role", "smol", "a/b", "--clear"],
    ]) {
      expect((await admin(...argv)).code, argv.join(" ")).toBe(2);
    }
    expect(fake.requests).toEqual([]);
  });
});
