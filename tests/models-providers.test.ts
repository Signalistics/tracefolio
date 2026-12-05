import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "../src/domain/ids";
import { CATALOG, isRemote } from "../src/domain/models/catalog";
import { decryptKey, encryptKey } from "../src/domain/models/crypto";
import { ModelError, type ModelErrorCode } from "../src/domain/models/errors";
import {
  addInstanceProvider, addPersonalKey, instanceProviders, providerKey, providersFor, removePersonalKey, removeProvider,
  setDiscovered, setPersonalModels, updateInstanceProvider,
} from "../src/domain/models/providers";
import { toResponse } from "../src/http/errors";
import { openDb } from "../src/store/db";

const SECRET = new TextEncoder().encode("a".repeat(32));
const OTHER_SECRET = new TextEncoder().encode("b".repeat(32));
const ROW = "row-one"; // what a stored key is bound to: its provider id
const KEY = "sk-live-0123456789abcdef-WXYZ";
const cfg = { modelSecret: SECRET };

let dir: string;
let db: Database;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-models-"));
  db = openDb(dir);
});
afterEach(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

const refused = (fn: () => unknown, code: ModelErrorCode = "bad_request") => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ModelError);
    expect((e as ModelError).code).toBe(code);
    expect((e as ModelError).message).not.toContain(KEY);
    return;
  }
  throw new Error("expected a ModelError");
};

describe("encryptKey and decryptKey", () => {
  test("a key comes back as it went in", () => {
    expect(decryptKey(SECRET, encryptKey(SECRET, KEY, ROW), ROW)).toBe(KEY);
  });

  test("two sealings of one key differ, and neither shows the key", () => {
    const [a, b] = [encryptKey(SECRET, KEY, ROW), encryptKey(SECRET, KEY, ROW)];
    expect(a).not.toBe(b);
    expect(a).not.toContain(KEY);
    expect(Buffer.from(a, "base64url").toString("latin1")).not.toContain(KEY);
  });

  test("a different secret cannot open it (RF5)", () => {
    refused(() => decryptKey(OTHER_SECRET, encryptKey(SECRET, KEY, ROW), ROW), "key_unreadable");
  });

  test("a value sealed for one row does not open for another", () => {
    refused(() => decryptKey(SECRET, encryptKey(SECRET, KEY, ROW), "row-two"), "key_unreadable");
  });

  test("a damaged or truncated value is unreadable, not a crash", () => {
    const sealed = encryptKey(SECRET, KEY, ROW);
    refused(() => decryptKey(SECRET, sealed.slice(0, 10), ROW), "key_unreadable");
    refused(() => decryptKey(SECRET, "", ROW), "key_unreadable");
    refused(() => decryptKey(SECRET, `${sealed.slice(0, -2)}AA`, ROW), "key_unreadable");
  });
});

describe("isRemote", () => {
  test.each([
    "http://127.0.0.1:4000", "http://localhost:11434", "http://[::1]:1", "http://10.0.0.5", "http://172.16.0.1", // test address
    "http://172.31.255.255", "http://192.168.50.10:4000", "http://169.254.1.1", "http://[fd12:3456::1]:80", // test address
    "http://[fe80::1]", "http://[::ffff:192.168.50.10]", `http://gpu.${"local"}:8000`, "http://box.internal/v1", // test address
    "http://nas.lan", "http://pi.home.arpa", `http://gpu.${"local"}./v1`,
  ])("%s is on this network", (url) => expect(isRemote(url)).toBe(false));

  test.each([
    "https://api.openai.com/v1", "http://8.8.8.8", "http://172.32.0.1", "http://172.15.0.1", "http://192.169.0.1", // test address
    "http://[2001:db8::1]", "http://[::ffff:8.8.8.8]", "http://localhost.example.com", "http://notlocal", "http://x.localhost.com",
    "http://[fec0::1]", "http://[fb00::1]", // test address
  ])("%s is remote", (url) => expect(isRemote(url)).toBe(true));
});

describe("the cloud list", () => {
  test("names each service once with its address and style", () => {
    expect(CATALOG.map((c) => c.id)).toEqual(["openai", "anthropic", "openrouter", "google", "groq", "mistral", "deepseek", "xai"]);
    const entry = (id: string) => CATALOG.find((c) => c.id === id)!;
    expect(entry("openai")).toMatchObject({ baseUrl: "https://api.openai.com/v1", api: "openai-chat" });
    expect(entry("anthropic")).toMatchObject({ baseUrl: "https://api.anthropic.com", api: "anthropic" });
    expect(CATALOG.filter((c) => c.api !== "openai-chat").map((c) => c.id)).toEqual(["anthropic"]);
    for (const c of CATALOG) expect(c.baseUrl).not.toEndWith("/");
  });
});

describe("instance providers", () => {
  const input = { name: "gpu-box", baseUrl: "http://192.168.50.10:4000/v1/", api: "openai-chat" as const }; // test address

  test("the key is stored sealed: no column holds it, the last four are kept, and it can be read back", () => {
    const p = addInstanceProvider(db, cfg, { ...input, key: KEY });
    expect(p.keyLast4).toBe("WXYZ");
    expect(JSON.stringify(p)).not.toContain(KEY);
    const row = db.query("SELECT * FROM model_providers WHERE id = ?").get(p.id) as Record<string, unknown>;
    for (const value of Object.values(row)) expect(String(value)).not.toContain(KEY);
    expect(row.key_enc).toBeTruthy();
    expect(providerKey(db, cfg, p.id)).toBe(KEY);
  });

  test("a provider with no key has none to read", () => {
    const p = addInstanceProvider(db, cfg, input);
    expect(p).toMatchObject({ owner: null, catalogId: null, keyLast4: null, models: [], manualModels: [], discoveredAt: null });
    expect(providerKey(db, cfg, p.id)).toBeNull();
  });

  test("the base URL loses its trailing slash and is marked remote by where it points", () => {
    expect(addInstanceProvider(db, cfg, input).baseUrl).toBe("http://192.168.50.10:4000/v1"); // test address
    expect(addInstanceProvider(db, cfg, { ...input, name: "cloud", baseUrl: "https://example.org//" }).baseUrl).toBe("https://example.org");
    const all = instanceProviders(db);
    expect(all.map((p) => [p.name, p.remote])).toEqual([["gpu-box", false], ["cloud", true]]);
  });

  test("an address that is not http or https is refused", () => {
    for (const baseUrl of ["ftp://x.example/v1", "file:///etc/passwd", "javascript:alert(1)", "gpu-box:4000", "", "http://u:p@host/v1", "http://host/v1?x=1", "http://host/v1#f"]) {
      refused(() => addInstanceProvider(db, cfg, { ...input, baseUrl }));
    }
    expect(instanceProviders(db)).toEqual([]);
  });

  test("a bad name, style, key or model list is refused and nothing is stored", () => {
    refused(() => addInstanceProvider(db, cfg, { ...input, name: "" }));
    refused(() => addInstanceProvider(db, cfg, { ...input, name: "Has Space" }));
    refused(() => addInstanceProvider(db, cfg, { ...input, api: "soap" as never }));
    refused(() => addInstanceProvider(db, cfg, { ...input, key: "" }));
    refused(() => addInstanceProvider(db, cfg, { ...input, key: "two words" }));
    refused(() => addInstanceProvider(db, cfg, { ...input, manualModels: [""] }));
    refused(() => addInstanceProvider(db, cfg, { ...input, manualModels: ["has space"] }));
    refused(() => addInstanceProvider(db, cfg, { ...input, manualModels: ["x".repeat(257)] }));
    refused(() => addInstanceProvider(db, cfg, { ...input, manualModels: "x" as never }));
    expect(instanceProviders(db)).toEqual([]);
  });

  test("a refused provider name says in words what a name may contain, not as a pattern", () => {
    expect(() => addInstanceProvider(db, cfg, { ...input, name: "Has Space" })).toThrow(
      "a provider name is 1 to 64 characters: lowercase letters a to z, digits, dots, underscores and hyphens, starting with a letter or a digit",
    );
  });

  test("a key too short to hide four characters keeps no last four", () => {
    expect(addInstanceProvider(db, cfg, { ...input, key: "abcd" }).keyLast4).toBeNull();
  });

  test("names are unique among instance providers", () => {
    addInstanceProvider(db, cfg, input);
    refused(() => addInstanceProvider(db, cfg, input));
    const other = addInstanceProvider(db, cfg, { ...input, name: "second" });
    refused(() => updateInstanceProvider(db, cfg, other.id, { name: "gpu-box" }));
    expect(updateInstanceProvider(db, cfg, other.id, { name: "second" }).name).toBe("second");
  });

  test("manual models are kept once each, in order", () => {
    const p = addInstanceProvider(db, cfg, { ...input, manualModels: ["b", "a", "b"] });
    expect(p.manualModels).toEqual(["b", "a"]);
  });

  test("pickable is what was found then what was typed in, an id in both once", () => {
    const p = addInstanceProvider(db, cfg, { ...input, manualModels: ["typed", "both"] });
    expect(p.pickable).toEqual(["typed", "both"]);
    setDiscovered(db, p.id, ["found", "both"], new Date("2026-11-27T10:00:00Z"));
    expect(providersFor(db, "alice").find((x) => x.id === p.id)!.pickable).toEqual(["found", "both", "typed"]);
  });

  test("an update changes what it names and leaves the rest, the key included", () => {
    const p = addInstanceProvider(db, cfg, { ...input, key: KEY, manualModels: ["m"] });
    setDiscovered(db, p.id, ["m", "n"], new Date("2026-11-27T10:00:00Z"));
    const renamed = updateInstanceProvider(db, cfg, p.id, { name: "renamed" });
    expect(renamed).toMatchObject({ name: "renamed", keyLast4: "WXYZ", manualModels: ["m"], models: ["m", "n"], discoveredAt: "2026-11-27T10:00:00.000Z" });
    expect(providerKey(db, cfg, p.id)).toBe(KEY);

    const newKey = "another-key-123456";
    expect(updateInstanceProvider(db, cfg, p.id, { key: newKey }).keyLast4).toBe("3456");
    expect(providerKey(db, cfg, p.id)).toBe(newKey);
    expect(updateInstanceProvider(db, cfg, p.id, { key: null })).toMatchObject({ keyLast4: null });
    expect(providerKey(db, cfg, p.id)).toBeNull();
  });

  test("a new address or style drops the models found at the old one", () => {
    const p = addInstanceProvider(db, cfg, input);
    setDiscovered(db, p.id, ["m"], new Date("2026-11-27T10:00:00Z"));
    const moved = updateInstanceProvider(db, cfg, p.id, { baseUrl: "http://192.168.50.11:4000/" }); // test address
    expect(moved).toMatchObject({ baseUrl: "http://192.168.50.11:4000", models: [], discoveredAt: null }); // test address
  });

  test("a saved key never follows the provider to another server: that move takes the key again, or its removal", () => {
    const p = addInstanceProvider(db, cfg, { ...input, key: KEY });
    const stored = () => providersFor(db, "alice")[0]!;
    for (const elsewhere of [
      "http://192.168.50.11:4000/v1", // test address: another host
      "http://192.168.50.10:4001/v1", // test address: another port
      "https://192.168.50.10:4000/v1", // test address: another scheme
    ]) {
      refused(() => updateInstanceProvider(db, cfg, p.id, { baseUrl: elsewhere }));
      refused(() => updateInstanceProvider(db, cfg, p.id, { baseUrl: elsewhere, name: "renamed" }));
    }
    expect(stored()).toMatchObject({ name: "gpu-box", baseUrl: "http://192.168.50.10:4000/v1", keyLast4: "WXYZ" }); // test address
    expect(providerKey(db, cfg, p.id)).toBe(KEY);

    // Another path on the same server is the same server: the key stays.
    expect(updateInstanceProvider(db, cfg, p.id, { baseUrl: "http://192.168.50.10:4000/v2" })).toMatchObject({ baseUrl: "http://192.168.50.10:4000/v2", keyLast4: "WXYZ" }); // test address
    expect(providerKey(db, cfg, p.id)).toBe(KEY);

    const newKey = "another-key-123456";
    expect(updateInstanceProvider(db, cfg, p.id, { baseUrl: "http://192.168.50.11:4000/v1", key: newKey }).keyLast4).toBe("3456"); // test address
    expect(providerKey(db, cfg, p.id)).toBe(newKey);
    expect(updateInstanceProvider(db, cfg, p.id, { baseUrl: "http://192.168.50.12:4000/v1", key: null })).toMatchObject({ hasKey: false }); // test address
    expect(providerKey(db, cfg, p.id)).toBeNull();
  });

  test("an update of nothing, or of a provider that is not there, is refused", () => {
    const p = addInstanceProvider(db, cfg, input);
    refused(() => updateInstanceProvider(db, cfg, p.id, { baseUrl: "ftp://x" }));
    refused(() => updateInstanceProvider(db, cfg, "nope", { name: "x" }), "not_found");
    expect(providersFor(db, "alice")[0]!.baseUrl).toBe("http://192.168.50.10:4000/v1"); // test address
  });

  test("setDiscovered records the list and when", () => {
    const p = addInstanceProvider(db, cfg, input);
    setDiscovered(db, p.id, ["x", "y"], new Date("2026-11-27T10:00:00Z"));
    expect(instanceProviders(db)[0]).toMatchObject({ models: ["x", "y"], discoveredAt: "2026-11-27T10:00:00.000Z" });
  });
});

describe("a key that a request header cannot carry", () => {
  const input = { name: "gpu-box", baseUrl: "http://192.168.50.10:4000/v1", api: "openai-chat" as const }; // test address
  const BAD = { "a space inside": "sk-two parts-1234", "a zero-width space": "sk-pasted-1234\u200B", "a non-ASCII letter": "sk-clé-123456" };

  for (const [what, key] of Object.entries(BAD)) {
    test(`a key with ${what} is refused in words, on both kinds of key, and nothing is stored`, () => {
      for (const save of [
        () => addInstanceProvider(db, cfg, { ...input, key }),
        () => addPersonalKey(db, cfg, "alice", "openai", key),
      ]) {
        refused(save);
        expect(() => save()).toThrow("printable ASCII");
      }
      expect(providersFor(db, "alice")).toEqual([]);
      const p = addInstanceProvider(db, cfg, { ...input, key: KEY });
      refused(() => updateInstanceProvider(db, cfg, p.id, { key }));
      expect(providerKey(db, cfg, p.id)).toBe(KEY);
    });
  }

  test("an ordinary key, punctuation and all, still saves", () => {
    const key = "sk-proj_AZaz09.~+/=!#$%&*?@^|-WXYZ";
    expect(providerKey(db, cfg, addInstanceProvider(db, cfg, { ...input, key }).id)).toBe(key);
    expect(providerKey(db, cfg, addPersonalKey(db, cfg, "alice", "openai", key).id)).toBe(key);
  });
});

describe("personal keys", () => {
  test("the address and style come from the cloud list; the key is sealed", () => {
    const p = addPersonalKey(db, cfg, "alice", "anthropic", KEY);
    expect(p).toMatchObject({
      owner: "alice", catalogId: "anthropic", name: "Anthropic", baseUrl: "https://api.anthropic.com", api: "anthropic",
      keyLast4: "WXYZ", remote: true,
    });
    expect(JSON.stringify(p)).not.toContain(KEY);
    expect(providerKey(db, cfg, p.id)).toBe(KEY);
  });

  test("a service that is not in the list is refused", () => {
    refused(() => addPersonalKey(db, cfg, "alice", "my-own-server", KEY));
    refused(() => addPersonalKey(db, cfg, "alice", "openai", ""));
    refused(() => addPersonalKey(db, cfg, "", "openai", KEY));
    expect(providersFor(db, "alice")).toEqual([]);
  });

  test("saving a key for a service again replaces the key and keeps the provider", () => {
    const first = addPersonalKey(db, cfg, "alice", "openai", KEY);
    const second = addPersonalKey(db, cfg, "alice", "openai", "sk-replacement-9999");
    expect(second.id).toBe(first.id);
    expect(second.keyLast4).toBe("9999");
    expect(providerKey(db, cfg, first.id)).toBe("sk-replacement-9999");
    expect(providersFor(db, "alice")).toHaveLength(1);
  });

  test("a personal key takes models typed by hand, which are offered with the ones found", () => {
    const p = addPersonalKey(db, cfg, "alice", "openai", KEY, ["typed-one", "typed-two", "typed-one"]);
    expect(p).toMatchObject({ manualModels: ["typed-one", "typed-two"], pickable: ["typed-one", "typed-two"] });
    setDiscovered(db, p.id, ["found", "typed-two"], new Date());
    expect(providersFor(db, "alice")[0]!.pickable).toEqual(["found", "typed-two", "typed-one"]);
  });

  test("saving the key again keeps the typed models unless new ones are given", () => {
    const first = addPersonalKey(db, cfg, "alice", "openai", KEY, ["typed-one"]);
    expect(addPersonalKey(db, cfg, "alice", "openai", "sk-replacement-9999").manualModels).toEqual(["typed-one"]);
    const third = addPersonalKey(db, cfg, "alice", "openai", KEY, ["typed-two"]);
    expect(third).toMatchObject({ id: first.id, manualModels: ["typed-two"], keyLast4: "WXYZ" });
  });

  test("typed models that are not model ids are refused, and nothing is stored or changed", () => {
    refused(() => addPersonalKey(db, cfg, "alice", "openai", KEY, ["has space"]));
    refused(() => addPersonalKey(db, cfg, "alice", "openai", KEY, "typed-one" as never));
    expect(providersFor(db, "alice")).toEqual([]);
    const p = addPersonalKey(db, cfg, "alice", "openai", KEY, ["typed-one"]);
    refused(() => addPersonalKey(db, cfg, "alice", "openai", "sk-replacement-9999", ["has space"]));
    expect(providersFor(db, "alice")[0]).toMatchObject({ manualModels: ["typed-one"], keyLast4: "WXYZ" });
    expect(providerKey(db, cfg, p.id)).toBe(KEY);
  });

  test("the owner changes a key's typed models without the key; the key stays", () => {
    const p = addPersonalKey(db, cfg, "alice", "openai", KEY);
    const changed = setPersonalModels(db, "alice", p.id, ["typed-one", "typed-one", "typed-two"]);
    expect(changed).toMatchObject({ id: p.id, manualModels: ["typed-one", "typed-two"], keyLast4: "WXYZ" });
    expect(providerKey(db, cfg, p.id)).toBe(KEY);
    expect(setPersonalModels(db, "alice", p.id, []).manualModels).toEqual([]);
    refused(() => setPersonalModels(db, "alice", p.id, ["has space"]));
    refused(() => setPersonalModels(db, "alice", p.id, undefined as never));
  });

  test("nobody else changes a key's typed models, and another's key answers as a missing one", () => {
    const shared = addInstanceProvider(db, cfg, { name: "shared", baseUrl: "http://10.0.0.2:4000", api: "openai-chat" }); // test address
    const p = addPersonalKey(db, cfg, "alice", "openai", KEY, ["typed-one"]);
    const messageOf = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return `${(e as ModelError).code}: ${(e as ModelError).message}`;
      }
      throw new Error("expected a refusal");
    };
    const missing = messageOf(() => setPersonalModels(db, "bob", "no-such-id", ["x"]));
    expect(missing).toStartWith("not_found");
    expect(messageOf(() => setPersonalModels(db, "bob", p.id, ["x"]))).toBe(missing);
    expect(messageOf(() => setPersonalModels(db, "alice", shared.id, ["x"]))).toBe(missing);
    expect(messageOf(() => removePersonalKey(db, "bob", p.id))).toBe(missing); // the answer the other owner-checked change gives
    expect(providersFor(db, "alice").map((x) => x.manualModels)).toEqual([[], ["typed-one"]]);
  });

  test("providersFor shows the instance's providers and the person's own, never another's", () => {
    const shared = addInstanceProvider(db, cfg, { name: "shared", baseUrl: "http://10.0.0.2:4000", api: "openai-chat" }); // test address
    const a = addPersonalKey(db, cfg, "alice", "openai", KEY);
    const b = addPersonalKey(db, cfg, "bob", "groq", "bobs-key-12345");
    expect(providersFor(db, "alice").map((p) => p.id)).toEqual([shared.id, a.id]);
    expect(providersFor(db, "bob").map((p) => p.id)).toEqual([shared.id, b.id]);
    expect(providersFor(db, "carol").map((p) => p.id)).toEqual([shared.id]);
    expect(instanceProviders(db).map((p) => p.id)).toEqual([shared.id]);
  });

  test("only the owner removes a personal key", () => {
    const p = addPersonalKey(db, cfg, "alice", "openai", KEY);
    refused(() => removePersonalKey(db, "bob", p.id), "not_found");
    expect(providersFor(db, "alice")).toHaveLength(1);
    removePersonalKey(db, "alice", p.id);
    expect(providersFor(db, "alice")).toEqual([]);
  });

  test("an instance provider is not a personal key, and the other way round", () => {
    const shared = addInstanceProvider(db, cfg, { name: "shared", baseUrl: "http://10.0.0.2:4000", api: "openai-chat" }); // test address
    const mine = addPersonalKey(db, cfg, "alice", "openai", KEY);
    refused(() => removePersonalKey(db, "alice", shared.id), "not_found");
    refused(() => removeProvider(db, mine.id), "not_found");
    refused(() => updateInstanceProvider(db, cfg, mine.id, { name: "x" }), "not_found");
    expect(providersFor(db, "alice")).toHaveLength(2);
  });
});

describe("a stored key belongs to its row", () => {
  test("a key_enc copied onto another provider is unreadable there", () => {
    const a = addInstanceProvider(db, cfg, { name: "first", baseUrl: "http://10.0.0.2:4000", api: "openai-chat", key: KEY }); // test address
    const b = addInstanceProvider(db, cfg, { name: "second", baseUrl: "http://10.0.0.3:4000", api: "openai-chat", key: "other-key-123456" }); // test address
    const mine = addPersonalKey(db, cfg, "alice", "openai", "alice-key-123456");
    const enc = (id: string) => (db.query("SELECT key_enc FROM model_providers WHERE id = ?").get(id) as { key_enc: string }).key_enc;
    db.query("UPDATE model_providers SET key_enc = ? WHERE id = ?").run(enc(a.id), b.id);
    db.query("UPDATE model_providers SET key_enc = ? WHERE id = ?").run(enc(a.id), mine.id);
    refused(() => providerKey(db, cfg, b.id), "key_unreadable");
    refused(() => providerKey(db, cfg, mine.id), "key_unreadable");
    expect(providerKey(db, cfg, a.id)).toBe(KEY);
  });

  test("the database itself allows one name per instance provider and one key per service per person", () => {
    const put = (owner: string | null, catalog: string | null, name: string) =>
      db.query("INSERT INTO model_providers (id, owner, catalog_id, name, base_url, api, created_at) VALUES (?, ?, ?, ?, 'https://x.example', 'openai-chat', 'now')").run(newId(), owner, catalog, name);
    put(null, null, "same");
    expect(() => put(null, null, "same")).toThrow();
    put("alice", "openai", "OpenAI");
    expect(() => put("alice", "openai", "OpenAI")).toThrow();
    expect(() => put("bob", "openai", "OpenAI")).not.toThrow();
    expect(() => put("alice", "groq", "Groq")).not.toThrow();
  });
});

describe("removing a provider", () => {
  test("takes the roles that use it along", () => {
    const p = addInstanceProvider(db, cfg, { name: "gone", baseUrl: "http://10.0.0.2:4000", api: "openai-chat" }); // test address
    const keep = addInstanceProvider(db, cfg, { name: "kept", baseUrl: "http://10.0.0.3:4000", api: "openai-chat" }); // test address
    const put = db.prepare("INSERT INTO model_roles (owner, role, provider_id, model, level) VALUES (?, ?, ?, ?, ?)");
    put.run("alice", "default", p.id, "m", null);
    put.run("", "smol", p.id, "m", "low");
    put.run("alice", "think", keep.id, "m", "high");
    removeProvider(db, p.id);
    const left = db.query("SELECT owner, role FROM model_roles").all();
    expect(left).toEqual([{ owner: "alice", role: "think" }]);
    refused(() => removeProvider(db, p.id), "not_found");
  });

  test("a role names a known role and a known level only", () => {
    const p = addInstanceProvider(db, cfg, { name: "gone", baseUrl: "http://10.0.0.2:4000", api: "openai-chat" }); // test address
    const put = (role: string, level: string | null) =>
      db.prepare("INSERT INTO model_roles (owner, role, provider_id, model, level) VALUES ('alice', ?, ?, 'm', ?)").run(role, p.id, level);
    expect(() => put("current", "high")).not.toThrow();
    expect(() => put("smol", "off")).toThrow(); // off is not a level
    expect(() => put("boss", null)).toThrow();
    expect(() => put("default", "extreme")).toThrow();
  });
});

describe("a lost or replaced key file (RF5)", () => {
  test("only the providers sealed under the old secret fail, and with key_unreadable", () => {
    const sealed = addInstanceProvider(db, cfg, { name: "old", baseUrl: "http://10.0.0.2:4000", api: "openai-chat", key: KEY }); // test address
    const lost = { modelSecret: OTHER_SECRET };
    const fresh = addInstanceProvider(db, lost, { name: "new", baseUrl: "http://10.0.0.3:4000", api: "openai-chat", key: "a-new-key-123456" }); // test address
    refused(() => providerKey(db, lost, sealed.id), "key_unreadable");
    expect(providerKey(db, lost, fresh.id)).toBe("a-new-key-123456");
    // listing never reads a key, so the page still loads and shows the provider
    expect(providersFor(db, "alice").map((p) => p.name)).toEqual(["old", "new"]);
    // entering the key again repairs it
    updateInstanceProvider(db, lost, sealed.id, { key: KEY });
    expect(providerKey(db, lost, sealed.id)).toBe(KEY);
  });
});

describe("how a ModelError answers", () => {
  test.each([
    ["bad_request", 400], ["not_found", 404], ["forbidden", 403], ["key_unreadable", 409], ["no_model", 409],
    ["provider_error", 502], ["provider_timeout", 504],
  ] as const)("%s is %i", async (code, status) => {
    const res = toResponse(new ModelError(code, "words"));
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: { code, message: "words" } });
  });
});
