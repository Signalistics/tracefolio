// The db capability's access rules: parsing them at publish, deciding read and write for a viewer at a
// path, and which version's rules are in force. Pure, apart from rulesFor's version reads.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config";
import { createArtifact, publishVersion } from "../src/domain/artifacts";
import { CapabilityError } from "../src/domain/capabilities";
import { DbError, rulesFor, rulesInForce } from "../src/domain/db";
import { access, canWriteRoot, dbLevel, parseRules, type DbLevel } from "../src/domain/db/rules";
import { openDb } from "../src/store/db";

const A = "Bob_owner_0123456789ab"; // Bob, the artifact's owner (22 chars, like a viewerId)
const K = "Alice_0123456789abcdef"; // Alice
const E = "Editor_0123456789abcde"; // an Editor (admin)

type Raw = Record<string, unknown>;
// An event page: everyone reads the replies, each person writes their own, an Editor may correct any.
const RSVPS: Raw[] = [{ path: "rsvps", read: "view", write: "admin" }, { path: "rsvps/{self}", read: "view", write: "interact" }];
// A daily check-in: Contributors read them all, and nobody, the owner included, changes another's.
const CHECKINS: Raw[] = [{ path: "checkins", read: "interact", write: "self" }, { path: "checkins/{self}", write: "interact" }];
// Feedback: each person writes their own entry, Editors read them all, and nobody changes another's.
const FEEDBACK: Raw[] = [{ path: "feedback", read: "admin", write: "self" }, { path: "feedback/{self}", read: "view", write: "interact" }];
// A journal: each person reads and writes only their own entry; not even the owner sees the others.
const JOURNAL: Raw[] = [{ path: "journal", read: "self", write: "self" }, { path: "journal/{self}", read: "view", write: "interact" }];
const LOCKED_ROOT: Raw[] = [{ path: "", write: "admin" }];
const STAFF_ONLY: Raw[] = [{ path: "data/staff-only", read: "admin" }];
const USERS_OPEN: Raw[] = [{ path: "data/users", read: "admin", write: "owner" }];
const NESTED: Raw[] = [{ path: "data", read: "view", write: "admin" }, { path: "data/{self}", read: "view", write: "interact" }];
const DATA_SELF: Raw[] = [{ path: "data/{self}", read: "view", write: "interact" }];
// A page that locks Alice's own reply by naming her id outright.
const NAMED_RSVP: Raw[] = [...RSVPS, { path: `rsvps/${K}`, write: "owner" }];

type Row = [string, Raw[], string, string | null, DbLevel, boolean, boolean];

const ROWS: Row[] = [
  ["defaults: a viewer reads shared data", [], "tasks/t1", K, "view", true, false],
  ["defaults: interact writes shared data", [], "tasks/t1", K, "interact", true, true],
  ["sibling subtree is invisible (admin)", [], `data/users/${A}/p`, K, "admin", false, false],
  ["sibling subtree is invisible (owner)", [], `data/users/${K}/p`, A, "owner", false, false],
  ["own subtree: interact writes", [], `data/users/${K}/p`, K, "interact", true, true],
  ["own subtree: view reads only", [], `data/users/${K}/p`, K, "view", true, false],
  ["rsvps: someone else's reply is read-only", RSVPS, `rsvps/${A}`, K, "interact", true, false],
  ["rsvps: own reply is writable", RSVPS, `rsvps/${K}`, K, "interact", true, true],
  ["rsvps: an editor changes anyone's", RSVPS, `rsvps/${K}`, E, "admin", true, true],
  ["rsvps: so does the owner", RSVPS, `rsvps/${K}`, A, "owner", true, true],
  ["check-ins: the owner reads one, never changes it", CHECKINS, `checkins/${K}`, A, "owner", true, false],
  ["check-ins: own is writable", CHECKINS, `checkins/${K}`, K, "interact", true, true],
  ["feedback: another's is hidden", FEEDBACK, `feedback/${A}`, K, "interact", false, false],
  ["feedback: own is writable", FEEDBACK, `feedback/${K}`, K, "interact", true, true],
  ["feedback: an admin reads, never writes", FEEDBACK, `feedback/${K}`, E, "admin", true, false],
  ["journal: hidden from the owner", JOURNAL, `journal/${K}`, A, "owner", false, false],
  ["locked root also locks own subtree", LOCKED_ROOT, `data/users/${K}/p`, K, "interact", true, false],
  ["read admin hides the document", STAFF_ONLY, "data/staff-only", K, "interact", false, false],

  // Beyond the brief's table: edges found in self-review.
  ["read admin hides what is below too", STAFF_ONLY, "data/staff-only/memos/m1", K, "interact", false, false],
  ["read admin: an admin reads and writes", STAFF_ONLY, "data/staff-only/memos/m1", E, "admin", true, true],
  ["own subtree's collection path", [], `data/users/${K}`, K, "interact", true, true],
  ["a sibling's collection path", [], `data/users/${A}`, K, "admin", false, false],
  ["the data/users prefix itself follows the root", [], "data/users", K, "view", true, false],
  ["a null viewer owns no subtree", [], `data/users/${K}/p`, null, "owner", false, false],
  ["a null viewer reads shared data", [], "tasks/t1", null, "interact", true, true],
  ["a null viewer under a {self} prefix gets only the prefix rule", RSVPS, `rsvps/${K}`, null, "interact", true, false],
  ["a viewer id equal to a literal segment owns nothing there", [], `data/users/${K}/p`, "users", "owner", false, false],
  ["the deepest {self} prefix decides", [{ path: "data/{self}", read: "view", write: "interact" }], `data/users/${K}/p`, "users", "owner", false, false],
  ["a rule at data/users opens siblings to its levels", USERS_OPEN, `data/users/${K}/p`, A, "owner", true, true],
  ["a rule at data/users: an admin reads siblings only", USERS_OPEN, `data/users/${K}/p`, E, "admin", true, false],
  ["a rule at data/users reaches own subtree by inheritance", USERS_OPEN, `data/users/${K}/p`, K, "interact", false, false],
  ["a declared data/users/{self} gives own back",
    [...USERS_OPEN, { path: "data/users/{self}", read: "view", write: "interact" }], `data/users/${K}/p`, K, "interact", true, true],
  ["a literal rule cannot open a sibling subtree", [{ path: `data/users/${A}/pub`, read: "view", write: "view" }],
    `data/users/${A}/pub/d`, K, "owner", false, false],
  ["a literal rule cannot open a sibling under a prefix rule", [...FEEDBACK, { path: `feedback/${A}/pub`, read: "view", write: "view" }],
    `feedback/${A}/pub/d`, K, "interact", false, false],
  ["dot-dot is not a way out of a subtree", [], `data/users/${K}/../x`, K, "owner", false, false],
  ["dot-dot is not a way into a subtree", [], `tasks/../data/users/${A}/p`, K, "owner", false, false],
  ["an empty segment is no path", [], "tasks//t1", K, "owner", false, false],
  // Each of with/without is "write at least read" before taking the lower: neither rule alone
  // lets an interact viewer write here, so taking the better of the two per action does not either.
  ["own subtree takes the better whole rule, not a mix",
    [{ path: "", read: "admin" }, { path: "data/users/{self}", read: "view", write: "owner" }], `data/users/${K}/p`, K, "interact", true, false],
  // Nested {self} prefixes (controller ruling): an outer prefix rule beside an outer {self} reaches
  // inner subtrees; with no outer prefix rule a sibling's stays hidden while the viewer's own stays reachable.
  ["nested: the outer prefix rule reads a sibling's data/users subtree", NESTED, `data/users/${A}/p`, K, "view", true, false],
  ["nested: an admin writes a sibling's data/users subtree", NESTED, `data/users/${A}/p`, E, "admin", true, true],
  ["nested: own data/users subtree inherits the outer prefix rule", NESTED, `data/users/${K}/p`, K, "interact", true, false],
  ["nested: a declared data/users/{self} gives own back",
    [...NESTED, { path: "data/users/{self}", write: "interact" }], `data/users/${K}/p`, K, "interact", true, true],
  ["nested: own subtree under the outer {self}", NESTED, `data/${K}/p`, K, "interact", true, true],
  ["nested: no outer prefix rule keeps a sibling hidden", DATA_SELF, `data/users/${A}/p`, K, "owner", false, false],
  // R7: with no rule at the sibling prefix, the viewer's own subtree is still reachable (root default).
  ["nested: no outer prefix rule still leaves own data/users subtree reachable", DATA_SELF, `data/users/${K}/p`, K, "owner", true, true],
  ["a literal rule naming a viewer's id outranks {self} at equal depth", NAMED_RSVP, `rsvps/${K}`, K, "interact", true, false],
  ["a literal rule naming another viewer is ignored for others", NAMED_RSVP, `rsvps/${K}`, A, "owner", true, true],
  ["self is a level nobody holds", [{ path: "x", read: "self", write: "self" }, { path: "x/{self}", read: "view", write: "view" }],
    "x/y", A, "owner", false, false],
];

describe("access", () => {
  test.each(ROWS)("%s", (_name, raw, path, viewer, level, read, write) => {
    expect(access(parseRules(raw), path, viewer, level)).toEqual({ read, write });
  });

  test("rules declared in any order decide the same", () => {
    for (const set of [RSVPS, CHECKINS, FEEDBACK, JOURNAL, NAMED_RSVP, NESTED, DATA_SELF, [...USERS_OPEN, ...LOCKED_ROOT, ...STAFF_ONLY]]) {
      const forward = parseRules(set);
      const backward = parseRules([...set].reverse());
      for (const path of ["tasks/t1", `rsvps/${A}`, `rsvps/${K}`, `checkins/${K}`, `feedback/${K}`, `journal/${K}`, `data/users/${K}/p`, "data/staff-only", `${K}/x`, `${A}/x`, `data/users/${A}/p`, `data/${K}/p`]) {
        for (const viewer of [A, K, null]) {
          for (const level of ["view", "interact", "admin", "owner"] as DbLevel[]) {
            expect(access(backward, path, viewer, level)).toEqual(access(forward, path, viewer, level));
          }
        }
      }
    }
  });

  test("the root is readable as a path", () => {
    expect(access([], "", K, "view")).toEqual({ read: true, write: false });
  });
});

describe("canWriteRoot", () => {
  test("follows the root rule, with writing implying reading", () => {
    expect(canWriteRoot([], "interact")).toBe(true);
    expect(canWriteRoot([], "view")).toBe(false);
    expect(canWriteRoot(parseRules(LOCKED_ROOT), "interact")).toBe(false);
    expect(canWriteRoot(parseRules(LOCKED_ROOT), "admin")).toBe(true);
    expect(canWriteRoot(parseRules([{ path: "", read: "admin" }]), "interact")).toBe(false);
    expect(canWriteRoot(parseRules([{ path: "", read: "admin" }]), "admin")).toBe(true);
  });
});

describe("dbLevel", () => {
  test("maps Folio levels to db levels", () => {
    expect(dbLevel("view")).toBe("view");
    expect(dbLevel("comment")).toBe("view");
    expect(dbLevel("interact")).toBe("interact");
    expect(dbLevel("admin")).toBe("admin");
    expect(dbLevel("owner")).toBe("owner");
  });
});

describe("parseRules", () => {
  const refused = (raw: unknown[]) => {
    try {
      parseRules(raw);
    } catch (e) {
      expect(e).toBeInstanceOf(CapabilityError);
      expect((e as CapabilityError).code).toBe("bad_capabilities");
      return;
    }
    throw new Error(`accepted ${JSON.stringify(raw)}`);
  };

  test("accepts each example rule set", () => {
    for (const set of [[], RSVPS, CHECKINS, FEEDBACK, JOURNAL, LOCKED_ROOT, STAFF_ONLY, USERS_OPEN]) {
      expect(parseRules(set).map((r) => r.path)).toEqual(set.map((r) => r.path as string));
    }
    expect(parseRules([{ path: "data/users/{self}" }])).toHaveLength(1);
    expect(parseRules(Array.from({ length: 64 }, (_, i) => ({ path: `p${i}` })))).toHaveLength(64);
  });

  test("more than 64 rules or a duplicate path", () => {
    refused(Array.from({ length: 65 }, (_, i) => ({ path: `p${i}` })));
    refused([{ path: "a", read: "view" }, { path: "a", write: "admin" }]);
    refused([{ path: "", read: "view" }, { path: "", write: "admin" }]);
  });

  test("a bad path", () => {
    for (const path of ["/a", "a/", "a//b", "a/../b", "a/./b", "a b", "a/{self}/b", "{self}/a", "a/{selfx}", "a/{SELF}", "a/self}"]) {
      refused([{ path }]);
    }
    refused([{ path: Array.from({ length: 17 }, () => "s").join("/") }]);
    refused([{ path: "x".repeat(201) }]);
    refused([{ path: 3 }]);
    refused([{}]);
  });

  test("a level outside view interact admin owner self", () => {
    for (const level of ["comment", "editor", "Owner", "", 3, null, true]) {
      refused([{ path: "a", read: level }]);
      refused([{ path: "a", write: level }]);
    }
  });

  test("self is refused on any rule but a declared {self} rule's parent path, and on the root", () => {
    refused([{ path: "rsvps", read: "view", write: "self" }]); // no rsvps/{self}
    refused([{ path: "rsvps", read: "view", write: "owner" }, { path: "rsvps/{self}", read: "view", write: "self" }]);
    refused([{ path: "rsvps", read: "view", write: "owner" }, { path: "rsvps/{self}", write: "interact" }, { path: "rsvps/x", write: "self" }]);
    refused([{ path: "data/users", read: "view", write: "self" }]); // the implicit data/users/{self} is not declared
    refused([{ path: "", read: "view", write: "self" }, { path: "{self}", read: "view", write: "interact" }]); // never on the root
  });

  test("read self without write self", () => {
    refused([{ path: "journal", read: "self", write: "owner" }, { path: "journal/{self}", read: "view", write: "interact" }]);
    refused([{ path: "journal", read: "self" }, { path: "journal/{self}", read: "view", write: "interact" }]);
  });

  test("a {self} rule at the root", () => {
    refused([{ path: "{self}" }]);
    refused([{ path: "{self}", read: "view", write: "interact" }]);
    refused([{ path: "", read: "view", write: "admin" }, { path: "{self}", read: "view", write: "interact" }]);
  });

  test("a {self} rule inside another {self} rule's subtree (R8)", () => {
    const inner = { read: "view", write: "interact" };
    refused([{ path: `data/users/${A}/inbox/{self}`, ...inner }]); // inside the implicit data/users/{self}
    refused([{ path: `data/users/${A}/{self}`, ...inner }]);
    refused([{ path: "data/users/x/{self}", ...inner }, { path: "data/users/{self}", ...inner }]); // declared outer
    refused([{ path: "data/x/{self}", ...inner }, { path: "data/{self}", ...inner }]);
    refused([...FEEDBACK, { path: `feedback/${A}/inner/{self}`, ...inner }]);
    refused([...FEEDBACK, { path: `feedback/${A}/{self}`, ...inner }]);
    refused([{ path: "a/b", read: "view", write: "owner" }, { path: "a/b/{self}", ...inner }, { path: "a/b/c/{self}", ...inner }]);
  });

  test("a nested {self} rule is refused whatever the declaration order", () => {
    const inner = { read: "view", write: "interact" };
    const sets: Raw[][] = [
      [...FEEDBACK, { path: `feedback/${A}/inner/{self}`, ...inner }],
      [{ path: `feedback/${A}/inner/{self}`, ...inner }, ...FEEDBACK],
      [{ path: `feedback/${A}/inner/{self}`, ...inner }, { path: "feedback/{self}", ...inner }, { path: "feedback", read: "view", write: "self" }],
    ];
    for (const set of sets) refused(set);
  });

  test("the one allowed nesting, data/{self} beside data/users/{self}, stays accepted", () => {
    expect(parseRules(NESTED)).toHaveLength(2);
    expect(parseRules([...NESTED].reverse())).toHaveLength(2);
    expect(parseRules(DATA_SELF)).toHaveLength(1);
    const explicit = [...DATA_SELF, { path: "data/users/{self}", read: "view", write: "interact" }];
    expect(parseRules(explicit)).toHaveLength(2);
    expect(parseRules([...explicit].reverse())).toHaveLength(2);
    expect(parseRules([...NESTED, { path: "data/users/{self}", write: "interact" }])).toHaveLength(3);
  });

  test("a path of too many segments gets the one path-grammar message", () => {
    const long = [...Array.from({ length: 16 }, () => "s"), "{self}"].join("/");
    expect(() => parseRules([{ path: long, read: "view", write: "interact" }])).toThrow(/path has 17 segments; the limit is 16/);
    expect(() => parseRules([{ path: Array.from({ length: 17 }, () => "s").join("/") }])).toThrow(/path has 17 segments; the limit is 16/);
  });

  test("a prefix rule of a {self} rule without both levels", () => {
    refused([{ path: "rsvps", read: "view" }, { path: "rsvps/{self}", write: "interact" }]);
    refused([{ path: "rsvps", write: "owner" }, { path: "rsvps/{self}", write: "interact" }]);
    refused([{ path: "data/users", read: "admin" }]); // the prefix of the implicit data/users/{self}
  });

  test("write below read when both are set", () => {
    refused([{ path: "a", read: "admin", write: "interact" }]);
    refused([{ path: "a", read: "owner", write: "view" }]);
  });

  test("a rule that is not an object, or has a key besides path, read and write", () => {
    refused([null]);
    refused(["a"]);
    refused([{ path: "a", raed: "admin" }]);
  });
});

describe("parseCapabilities", () => {
  test("refuses a bad db rule and keeps good ones as declared", async () => {
    const { parseCapabilities } = await import("../src/domain/capabilities");
    expect(() => parseCapabilities({ db: { rules: [{ path: "a", read: "comment" }] } })).toThrow(CapabilityError);
    expect(() => parseCapabilities({ db: { rules: [{ path: "rsvps", read: "view" }, { path: "rsvps/{self}" }] } })).toThrow(CapabilityError);
    const caps = { db: { rules: RSVPS } };
    expect(parseCapabilities(caps)).toEqual({ db: { rules: RSVPS } });
  });
});

describe("rulesFor", () => {
  let dir: string;
  let db: Database;
  let cfg: Config;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "folio-dbrules-"));
    cfg = loadConfig({ FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "k", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir });
    db = openDb(dir);
  });
  afterEach(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const page = new TextEncoder().encode("<title>t</title>");
  const make = (capabilities: Record<string, unknown>, type?: string) =>
    createArtifact(db, cfg, { owner: "bob", author: "bob", page, files: [], capabilities, type });
  const publish = (id: string, baseVersion: number, capabilities: Record<string, unknown>) =>
    publishVersion(db, cfg, id, { author: "bob", baseVersion, files: [], capabilities });
  const paths = (rules: { path: string }[]) => rules.map((r) => r.path);

  test("rulesFor is the current version's rules, whichever version is asked about", async () => {
    const { id } = await make({ sample: {} });
    await publish(id, 1, { db: { rules: RSVPS } });
    expect(paths(rulesFor(db, id)!)).toEqual(["rsvps", "rsvps/{self}"]);
  });

  test("the current version's db wins over an older one's, and {db: {}} means the defaults", async () => {
    const { id } = await make({ db: { rules: FEEDBACK } });
    await publish(id, 1, { db: {} });
    expect(rulesFor(db, id)).toEqual([]);
    await publish(id, 2, { db: { rules: RSVPS } });
    expect(paths(rulesFor(db, id)!)).toEqual(["rsvps", "rsvps/{self}"]);
  });

  test("when the current version declares no db, nothing is in force: rulesFor is null, rulesInForce refuses unavailable", async () => {
    const { id } = await make({ db: { rules: FEEDBACK } });
    await publish(id, 1, { sample: {} });
    expect(rulesFor(db, id)).toBeNull();
    let err: unknown;
    try {
      rulesInForce(db, id);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(DbError);
    expect((err as DbError).code).toBe("unavailable");
  });

  test("a later version that declares db again puts the current rules back in force", async () => {
    const { id } = await make({ db: { rules: FEEDBACK } });
    await publish(id, 1, { sample: {} });
    expect(rulesFor(db, id)).toBeNull();
    await publish(id, 2, { db: { rules: RSVPS } });
    expect(paths(rulesInForce(db, id))).toEqual(["rsvps", "rsvps/{self}"]);
  });

  test("no db anywhere: nothing in force", async () => {
    const { id } = await make({ sample: {} });
    expect(rulesFor(db, id)).toBeNull();
  });

  test("an artifact made from a type takes the newest version's rules first, as any other does", async () => {
    const { id } = await make({ db: { rules: FEEDBACK } }, "docs");
    await publish(id, 1, { db: { rules: RSVPS } });
    expect(paths(rulesFor(db, id)!)).toEqual(["rsvps", "rsvps/{self}"]);
    await publish(id, 2, { sample: {} });
    expect(rulesFor(db, id)).toBeNull(); // the typed artifact's first version is no fallback either
  });
});
