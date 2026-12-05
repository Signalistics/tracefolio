import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CATALOG } from "../src/domain/models/catalog";
import { ModelError, type ModelErrorCode } from "../src/domain/models/errors";
import { addInstanceProvider, addPersonalKey, removePersonalKey, removeProvider } from "../src/domain/models/providers";
import {
  choiceFromText, defaultsView, formatChoice, parseChoice, resolve, roleView, setChoice, setDefaultChoice, TIER_ROLES,
} from "../src/domain/models/roles";
import { openDb } from "../src/store/db";

const cfg = { modelSecret: new TextEncoder().encode("a".repeat(32)) };
const KEY = "sk-live-0123456789abcdef-WXYZ";

let dir: string;
let db: Database;
let lan: string; // instance provider ids
let cloud: string;
let aliceKey: string; // personal provider ids
let bobKey: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-roles-"));
  db = openDb(dir);
  lan = addInstanceProvider(db, cfg, { name: "lan", baseUrl: "http://10.0.0.5:8000/v1", api: "openai-chat" }).id; // test address
  cloud = addInstanceProvider(db, cfg, { name: "cloud", baseUrl: "https://api.example.com/v1", api: "openai-chat" }).id;
  aliceKey = addPersonalKey(db, cfg, "alice", CATALOG[0]!.id, KEY).id;
  bobKey = addPersonalKey(db, cfg, "bob", CATALOG[0]!.id, KEY).id;
});
afterEach(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

const refused = (fn: () => unknown, code: ModelErrorCode) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ModelError);
    expect((e as ModelError).code).toBe(code);
    return;
  }
  throw new Error("expected a ModelError");
};
const pick = (providerId: string, model: string, level: "low" | "medium" | "high" | null = null) => ({ providerId, model, level });
const rowCount = () => (db.query("SELECT COUNT(*) AS n FROM model_roles").get() as { n: number }).n;

describe("the fallback order", () => {
  test("own role, then admin's role, then own default, then admin's default, then no_model", () => {
    refused(() => resolve(db, "alice", "think"), "no_model");

    setDefaultChoice(db, "default", pick(lan, "admin-default"));
    expect(resolve(db, "alice", "think")).toMatchObject({ from: "admin-default", choice: pick(lan, "admin-default"), provider: { id: lan } });

    setChoice(db, "alice", "default", pick(aliceKey, "own-default", "low"));
    expect(resolve(db, "alice", "think")).toMatchObject({ from: "your-default", choice: pick(aliceKey, "own-default", "low"), provider: { id: aliceKey } });

    setDefaultChoice(db, "think", pick(cloud, "admin-think", "high"));
    expect(resolve(db, "alice", "think")).toMatchObject({ from: "admin", choice: pick(cloud, "admin-think", "high") });

    setChoice(db, "alice", "think", pick(aliceKey, "own-think"));
    expect(resolve(db, "alice", "think")).toMatchObject({ from: "you", choice: pick(aliceKey, "own-think") });
  });

  test("the default role itself is own, then the admin's", () => {
    setDefaultChoice(db, "default", pick(lan, "m"));
    expect(resolve(db, "alice", "default").from).toBe("admin");
    setChoice(db, "alice", "default", pick(lan, "mine"));
    expect(resolve(db, "alice", "default").from).toBe("you");
  });

  test("one person's roles never reach another", () => {
    setChoice(db, "alice", "think", pick(aliceKey, "m"));
    refused(() => resolve(db, "bob", "think"), "no_model");
  });

  test("current is the person's own, else whatever default resolves to", () => {
    setDefaultChoice(db, "default", pick(lan, "admin-default"));
    expect(resolve(db, "alice", "current")).toMatchObject({ from: "admin-default", choice: pick(lan, "admin-default") });
    setChoice(db, "alice", "default", pick(lan, "mine"));
    expect(resolve(db, "alice", "current")).toMatchObject({ from: "your-default", choice: pick(lan, "mine") });
    setChoice(db, "alice", "current", pick(cloud, "now", "medium"));
    expect(resolve(db, "alice", "current")).toMatchObject({ from: "you", choice: pick(cloud, "now", "medium") });
  });

  test("current with nothing set anywhere is no_model", () => {
    refused(() => resolve(db, "alice", "current"), "no_model");
  });

  test("an admin row naming a personal provider is ignored when read, even if one got in", () => {
    setDefaultChoice(db, "think", pick(lan, "ok"));
    db.query("UPDATE model_roles SET provider_id = ? WHERE owner = '' AND role = 'think'").run(bobKey);
    refused(() => resolve(db, "bob", "think"), "no_model");
    refused(() => resolve(db, "alice", "think"), "no_model");
  });

  test("a person's row naming someone else's provider is ignored when read", () => {
    setChoice(db, "alice", "think", pick(aliceKey, "ok"));
    db.query("UPDATE model_roles SET provider_id = ? WHERE owner = 'alice' AND role = 'think'").run(bobKey);
    refused(() => resolve(db, "alice", "think"), "no_model");
  });

  test("the model need not be in the provider's lists", () => {
    setChoice(db, "alice", "think", pick(lan, "never-listed"));
    expect(resolve(db, "alice", "think").choice.model).toBe("never-listed");
  });
});

describe("writing a choice", () => {
  test("a role on someone else's personal provider is forbidden and stores nothing (RF4)", () => {
    refused(() => setChoice(db, "alice", "think", pick(bobKey, "m")), "forbidden");
    expect(rowCount()).toBe(0);
  });

  test("a provider id that does not exist is forbidden too, not not_found", () => {
    refused(() => setChoice(db, "alice", "think", pick("nope", "m")), "forbidden");
    expect(rowCount()).toBe(0);
  });

  test("a person may use the instance's providers and their own", () => {
    setChoice(db, "alice", "think", pick(lan, "m"));
    setChoice(db, "alice", "smol", pick(aliceKey, "m"));
    expect(rowCount()).toBe(2);
  });

  test("an admin default on a personal provider is forbidden; on a missing one too", () => {
    refused(() => setDefaultChoice(db, "think", pick(aliceKey, "m")), "forbidden");
    refused(() => setDefaultChoice(db, "think", pick("nope", "m")), "forbidden");
    expect(rowCount()).toBe(0);
  });

  test("setting again replaces; null clears", () => {
    setChoice(db, "alice", "think", pick(lan, "a"));
    setChoice(db, "alice", "think", pick(cloud, "b", "high"));
    expect(rowCount()).toBe(1);
    expect(resolve(db, "alice", "think").choice).toEqual(pick(cloud, "b", "high"));
    setChoice(db, "alice", "think", null);
    expect(rowCount()).toBe(0);
    setDefaultChoice(db, "think", pick(lan, "a"));
    setDefaultChoice(db, "think", null);
    expect(rowCount()).toBe(0);
  });

  test("bad input is bad_request", () => {
    refused(() => setChoice(db, "alice", "nonsense" as never, pick(lan, "m")), "bad_request");
    refused(() => setChoice(db, "alice", "think", pick(lan, "")), "bad_request");
    refused(() => setChoice(db, "alice", "think", pick(lan, "has space")), "bad_request");
    refused(() => setChoice(db, "alice", "think", pick(lan, "x".repeat(257))), "bad_request");
    refused(() => setChoice(db, "alice", "think", pick(lan, "bell\u0007")), "bad_request");
    refused(() => setDefaultChoice(db, "think", pick(lan, "has space")), "bad_request");
    refused(() => setChoice(db, "alice", "think", pick(lan, "m", "extreme" as never)), "bad_request");
    refused(() => setChoice(db, "alice", "think", { providerId: lan, model: "m" } as never), "bad_request");
    refused(() => setChoice(db, "", "think", pick(lan, "m")), "bad_request");
    refused(() => setChoice(db, undefined as never, "think", pick(lan, "m")), "bad_request");
    refused(() => setDefaultChoice(db, "current" as never, pick(lan, "m")), "bad_request");
    refused(() => setDefaultChoice(db, "think", pick(lan, "m", "extreme" as never)), "bad_request");
    expect(rowCount()).toBe(0);
  });

  test("a model id of up to 256 characters, with / and : in it, is kept", () => {
    const long = `org/${"x".repeat(249)}:v1`;
    expect(long.length).toBe(256);
    setChoice(db, "alice", "think", pick(lan, long));
    expect(resolve(db, "alice", "think").choice.model).toBe(long);
  });

  test("a person cannot be the admin's reserved owner", () => {
    refused(() => resolve(db, "", "think"), "bad_request");
    refused(() => resolve(db, "alice", "nonsense" as never), "bad_request");
    refused(() => roleView(db, ""), "bad_request");
  });
});

describe("deleting a provider (RF2)", () => {
  test("roles on a deleted instance provider fall back as if unset", () => {
    setDefaultChoice(db, "default", pick(cloud, "backstop"));
    setDefaultChoice(db, "think", pick(lan, "admin-think"));
    setChoice(db, "alice", "think", pick(lan, "own-think"));
    setChoice(db, "alice", "default", pick(lan, "own-default"));
    setChoice(db, "alice", "current", pick(lan, "now"));
    removeProvider(db, lan);
    expect(resolve(db, "alice", "think")).toMatchObject({ from: "admin-default", choice: pick(cloud, "backstop") });
    expect(resolve(db, "alice", "current")).toMatchObject({ from: "admin-default" });
    const view = roleView(db, "alice");
    expect(view.find((v) => v.slot === "think")).toMatchObject({ own: null, resolved: { from: "admin-default" } });
    expect(defaultsView(db).find((d) => d.role === "think")).toEqual({ role: "think", choice: null, provider: null });
  });

  test("roles on a removed personal key fall back", () => {
    setDefaultChoice(db, "think", pick(lan, "admin-think"));
    setChoice(db, "alice", "think", pick(aliceKey, "own"));
    removePersonalKey(db, "alice", aliceKey);
    expect(resolve(db, "alice", "think")).toMatchObject({ from: "admin", choice: pick(lan, "admin-think") });
  });

  test("replacing a personal key keeps the roles that use it", () => {
    setChoice(db, "alice", "think", pick(aliceKey, "own"));
    addPersonalKey(db, cfg, "alice", CATALOG[0]!.id, "sk-another-0123456789");
    expect(resolve(db, "alice", "think").from).toBe("you");
  });
});

describe("the views", () => {
  test("roleView lists every slot with what is own and what it resolves to", () => {
    setDefaultChoice(db, "default", pick(lan, "d"));
    setChoice(db, "alice", "smol", pick(cloud, "s", "low"));
    const view = roleView(db, "alice");
    expect(view.map((v) => v.slot)).toEqual(["default", "smol", "think", "vision", "comments", "current"]);
    expect(view.find((v) => v.slot === "smol")).toMatchObject({ own: pick(cloud, "s", "low"), resolved: { from: "you" } });
    expect(view.find((v) => v.slot === "think")).toMatchObject({ own: null, resolved: { from: "admin-default" } });
    expect(view.find((v) => v.slot === "current")).toMatchObject({ own: null, resolved: { from: "admin-default" } });
  });

  test("roleView shows a null resolution when nothing is set", () => {
    expect(roleView(db, "alice").every((v) => v.own === null && v.resolved === null)).toBe(true);
  });

  test("defaultsView lists every role with its provider", () => {
    setDefaultChoice(db, "vision", pick(cloud, "v"));
    const view = defaultsView(db);
    expect(view.map((v) => v.role)).toEqual(["default", "smol", "think", "vision", "comments"]);
    expect(view.find((v) => v.role === "vision")).toMatchObject({ choice: pick(cloud, "v"), provider: { id: cloud, name: "cloud" } });
    expect(view.find((v) => v.role === "think")).toEqual({ role: "think", choice: null, provider: null });
  });
});

describe("the text form", () => {
  test("model ids may hold / and :, and only a trailing level is a level", () => {
    expect(parseChoice("lan/qwen/qwen3:32b:high")).toEqual({ providerName: "lan", model: "qwen/qwen3:32b", level: "high" });
    expect(parseChoice("lan/m:q4")).toEqual({ providerName: "lan", model: "m:q4", level: null });
    expect(parseChoice("lan/m")).toEqual({ providerName: "lan", model: "m", level: null });
    expect(parseChoice("lan/m:off")).toEqual({ providerName: "lan", model: "m:off", level: null }); // off is not a level: part of the id
    expect(parseChoice("lan/high:low")).toEqual({ providerName: "lan", model: "high", level: "low" });
  });

  test("anything else is refused, not repaired", () => {
    for (const bad of ["", "lan", "/m", "lan/", "lan/:high", "lan/m n", "Lan/m", " lan/m"]) refused(() => parseChoice(bad), "bad_request");
    refused(() => parseChoice(7 as never), "bad_request");
  });

  test("formatChoice is the inverse of parseChoice", () => {
    for (const text of ["lan/qwen/qwen3:32b:high", "lan/m:q4", "cloud/m", "lan/m:off"]) expect(formatChoice(parseChoice(text))).toBe(text);
  });

  test("choiceFromText finds the instance provider by name", () => {
    expect(choiceFromText(db, "lan/qwen/qwen3:32b:high")).toEqual(pick(lan, "qwen/qwen3:32b", "high"));
    refused(() => choiceFromText(db, "ghost/m"), "bad_request");
    refused(() => choiceFromText(db, "m"), "bad_request");
  });
});

test("contract tiers ask for roles", () => {
  expect(TIER_ROLES).toEqual({ default: "default", quick: "smol", complex: "think" });
});
