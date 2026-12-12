// The /api/models routes: what a person sees, who may change what, that a key never comes back, and the
// save-then-discover answer. The providers are the fake provider on this machine; the domain's own rules
// are pinned in models-providers, models-roles and models-ask, so this file checks the routes' shape,
// their gating and the refusals (RF4).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { CATALOG } from "../src/domain/models/catalog";
import { createAgentToken } from "../src/domain/tokens";
import { fakeProvider, MODEL_IDS } from "./support/fake-provider";
import { GATEWAY, start, stop, type Running } from "./support/servers";

setDefaultTimeout(30_000);

const INSTANCE_KEY = "sk-inst-0123456789abcdef-KEY1";
const BOB_KEY = "sk-live-bob-0123456789-BBBBBB";
const CAROL_KEY = "sk-live-carol-0123456789-CCCCCC";
const as = (name: string) => ({ ...GATEWAY, "Remote-User": name });

const fake = fakeProvider();
let r: Running;
beforeAll(async () => {
  r = await start({ FOLIO_ADMINS: "alice" });
});
afterAll(async () => {
  await stop(r);
  fake.stop();
});
beforeEach(() => fake.reset());
afterEach(() => {
  r.srv.db.run("DELETE FROM model_roles");
  r.srv.db.run("DELETE FROM model_providers");
});

function call(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Response> {
  return fetch(`${r.app}/api/models${path}`, {
    method,
    headers: body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function okJson(res: Response, status = 200): Promise<any> {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return JSON.parse(text);
}

async function errorCode(res: Response, status: number): Promise<string> {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return (JSON.parse(text) as { error: { code: string } }).error.code;
}

const addLan = (extra: Record<string, unknown> = {}, name = "lan") =>
  call("POST", "/providers", as("alice"), { name, baseUrl: fake.url, api: "openai-chat", key: INSTANCE_KEY, ...extra });
const view = async (who: string) => okJson(await call("GET", "", as(who)));
const count = (sql: string, ...args: string[]) => (r.srv.db.query(sql).get(...args) as { n: number }).n;

describe("what a person sees", () => {
  test("a member gets admin:false, the catalog, the providers and their roles, and no defaults", async () => {
    await okJson(await addLan(), 201);
    const bob = await view("bob");
    expect(bob.admin).toBe(false);
    expect("defaults" in bob).toBe(false);
    expect("defaultProviders" in bob).toBe(false);
    expect(bob.catalog).toEqual(CATALOG);
    expect(bob.providers.map((p: { name: string }) => p.name)).toEqual(["lan"]);
    // Of an instance provider a member sees what a model select needs, never its address or key ending (F3).
    expect(bob.providers[0]).toEqual({ id: bob.providers[0].id, owner: null, name: "lan", pickable: MODEL_IDS, remote: false });
    expect(bob.roles.map((x: { slot: string }) => x.slot)).toEqual(["default", "smol", "think", "vision", "comments", "current"]);
    expect(bob.roles.every((x: { own: unknown; resolved: unknown }) => x.own === null && x.resolved === null)).toBe(true);
  });

  test("the view names the thinking levels and the API styles, so a page offers only those", async () => {
    const bob = await view("bob");
    expect(bob.levels).toEqual(["low", "medium", "high"]);
    expect(bob.apiStyles).toEqual(["openai-chat", "openai-responses", "anthropic"]);
  });

  test("the view says in words what a provider name may contain, for the form's hint", async () => {
    expect((await view("alice")).providerNameRule).toBe("1 to 64 characters: lowercase letters a to z, digits, dots, underscores and hyphens, starting with a letter or a digit");
  });

  test("a member's whole answer never holds an instance provider's address or key ending", async () => {
    const { provider } = await okJson(await addLan(), 201);
    await okJson(await call("PUT", "/defaults/default", as("alice"), { providerId: provider.id, model: "model-one", level: null }));
    await okJson(await call("PUT", "/defaults/smol", as("alice"), { providerId: provider.id, model: "model-two", level: "low" }));
    const answers = [
      await (await call("GET", "", as("bob"))).text(),
      await (await call("PUT", "/roles/think", as("bob"), { providerId: provider.id, model: "model-one", level: null })).text(),
      await (await call("GET", "", as("bob"))).text(),
    ];
    for (const answer of answers) {
      const { catalog, ...rest } = JSON.parse(answer); // the catalog is the public cloud services' addresses
      const text = JSON.stringify(rest);
      expect(text).toContain("model-one"); // the answer is about this provider
      expect(text).not.toContain(fake.url);
      expect(text).not.toContain(new URL(fake.url).host);
      expect(text).not.toContain(INSTANCE_KEY.slice(-4));
      expect(text).not.toContain("baseUrl");
      expect(text).not.toContain("keyLast4");
      expect(text).not.toContain("hasKey");
    }
  });

  test("a role's provider and a default's provider are the brief form, for an admin too", async () => {
    const { provider } = await okJson(await addLan(), 201);
    await okJson(await call("PUT", "/defaults/default", as("alice"), { providerId: provider.id, model: "model-one", level: null }));
    const brief = { id: provider.id, name: "lan", remote: false };
    for (const who of ["alice", "bob"]) {
      const v = await view(who);
      for (const role of v.roles) expect(role.resolved.provider).toEqual(brief);
    }
    const alice = await view("alice");
    expect(alice.defaults[0].provider).toEqual(brief);
    expect(alice.defaultProviders).toEqual([{ id: provider.id, name: "lan", pickable: MODEL_IDS, remote: false }]);
    const put = await okJson(await call("PUT", "/defaults/smol", as("alice"), { providerId: provider.id, model: "model-two", level: null }));
    expect(put.defaults.find((d: { role: string }) => d.role === "smol").provider).toEqual(brief);
    const roles = await okJson(await call("PUT", "/roles/vision", as("bob"), { providerId: provider.id, model: "model-two", level: null }));
    expect(roles.roles.find((x: { slot: string }) => x.slot === "vision").resolved.provider).toEqual(brief);
  });

  test("an admin sees the instance's providers in full", async () => {
    await okJson(await addLan(), 201);
    const alice = await view("alice");
    expect(alice.providers[0]).toMatchObject({ owner: null, baseUrl: fake.url, api: "openai-chat", remote: false, hasKey: true, keyLast4: INSTANCE_KEY.slice(-4) });
  });

  test("an admin gets admin:true and the defaults, one per role", async () => {
    const alice = await view("alice");
    expect(alice.admin).toBe(true);
    expect(alice.defaults.map((d: { role: string; choice: unknown }) => [d.role, d.choice])).toEqual(
      ["default", "smol", "think", "vision", "comments"].map((role) => [role, null]),
    );
  });

  test("a person sees the instance's providers and their own keys, never another person's", async () => {
    await addLan();
    await okJson(await call("POST", "/keys", as("bob"), { catalogId: "openai", key: BOB_KEY }));
    expect((await view("bob")).providers.map((p: { name: string }) => p.name)).toEqual(["lan", "OpenAI"]);
    expect((await view("carol")).providers.map((p: { name: string }) => p.name)).toEqual(["lan"]);
    const own = (await view("bob")).providers[1];
    expect(own).toMatchObject({ owner: "bob", catalogId: "openai", remote: true, keyLast4: BOB_KEY.slice(-4) });
  });

  test("an admin's view names the providers a default may use: the instance's, not the admin's own key", async () => {
    const { provider } = await okJson(await addLan(), 201);
    const own = await okJson(await call("POST", "/keys", as("alice"), { catalogId: "openai", key: BOB_KEY }));
    const alice = await view("alice");
    expect(alice.providers.map((p: { id: string }) => p.id)).toEqual([provider.id, own.provider.id]);
    expect(alice.defaultProviders.map((p: { id: string }) => p.id)).toEqual([provider.id]);
    expect(alice.defaultProviders[0]).toEqual({ id: provider.id, name: "lan", pickable: MODEL_IDS, remote: false });
  });

  test("a role set by the admin's default shows who it comes from", async () => {
    const { provider } = await okJson(await addLan(), 201);
    await okJson(await call("PUT", "/defaults/default", as("alice"), { providerId: provider.id, model: "model-one", level: "low" }));
    const bob = (await view("bob")).roles.find((x: { slot: string }) => x.slot === "smol");
    expect(bob.own).toBeNull();
    expect(bob.resolved).toMatchObject({ from: "admin-default", choice: { model: "model-one", level: "low" }, provider: { name: "lan", remote: false } });
    expect((await view("alice")).defaults[0]).toMatchObject({ role: "default", choice: { model: "model-one" }, provider: { name: "lan" } });
  });
});

describe("who may change what", () => {
  test("a member's POST, PATCH and DELETE of an instance provider are 403 not_admin and change nothing", async () => {
    const { provider } = await okJson(await addLan(), 201);
    const body = { name: "mine", baseUrl: fake.url, api: "openai-chat" };
    expect(await errorCode(await call("POST", "/providers", as("bob"), body), 403)).toBe("not_admin");
    expect(await errorCode(await call("PATCH", `/providers/${provider.id}`, as("bob"), { name: "taken" }), 403)).toBe("not_admin");
    expect(await errorCode(await call("DELETE", `/providers/${provider.id}`, as("bob")), 403)).toBe("not_admin");
    expect(await errorCode(await call("PUT", "/defaults/default", as("bob"), null), 403)).toBe("not_admin");
    expect((await view("alice")).providers.map((p: { name: string }) => p.name)).toEqual(["lan"]);
  });

  test("an admin adds, changes and removes an instance provider; a key of \"\" clears it and an absent key keeps it", async () => {
    const added = await okJson(await addLan({ manualModels: ["typed-one"] }), 201);
    const id = added.provider.id;
    expect(added.provider).toMatchObject({ name: "lan", manualModels: ["typed-one"], keyLast4: INSTANCE_KEY.slice(-4) });
    const renamed = await okJson(await call("PATCH", `/providers/${id}`, as("alice"), { name: "gateway" }));
    expect(renamed.provider).toMatchObject({ name: "gateway", keyLast4: INSTANCE_KEY.slice(-4) });
    const cleared = await okJson(await call("PATCH", `/providers/${id}`, as("alice"), { key: "" }));
    expect(cleared.provider).toMatchObject({ name: "gateway", keyLast4: null });
    expect(await okJson(await call("DELETE", `/providers/${id}`, as("alice")))).toEqual({ removed: true });
    expect((await view("alice")).providers).toEqual([]);
  });

  test("a bad provider is 400 and a name in use is 400; an unknown id is 404", async () => {
    const { provider } = await okJson(await addLan(), 201);
    expect(await errorCode(await addLan(), 400)).toBe("bad_request"); // the name is taken
    expect(await errorCode(await call("POST", "/providers", as("alice"), { name: "x", baseUrl: "ftp://example.com", api: "openai-chat" }), 400)).toBe("bad_request");
    expect(await errorCode(await call("POST", "/providers", as("alice"), { name: "x", baseUrl: fake.url, api: "smoke-signals" }), 400)).toBe("bad_request");
    expect(await errorCode(await call("POST", "/providers", as("alice"), { name: "x" }), 400)).toBe("bad_request");
    for (const field of [{ name: 5 }, { baseUrl: [fake.url] }, { baseUrl: 5 }, { api: ["openai-chat"] }]) {
      const body = { name: "x", baseUrl: fake.url, api: "openai-chat", ...field };
      expect(await errorCode(await call("POST", "/providers", as("alice"), body), 400), JSON.stringify(field)).toBe("bad_request");
      expect(await errorCode(await call("PATCH", `/providers/${provider.id}`, as("alice"), field), 400), JSON.stringify(field)).toBe("bad_request");
    }
    expect(await errorCode(await call("PATCH", "/providers/nope", as("alice"), { name: "y" }), 404)).toBe("not_found");
    expect(await errorCode(await call("DELETE", "/providers/nope", as("alice")), 404)).toBe("not_found");
  });

  test("an admin cannot reach someone's personal key through the instance routes", async () => {
    const { provider } = await okJson(await call("POST", "/keys", as("bob"), { catalogId: "openai", key: BOB_KEY }));
    expect(await errorCode(await call("PATCH", `/providers/${provider.id}`, as("alice"), { name: "mine" }), 404)).toBe("not_found");
    expect(await errorCode(await call("DELETE", `/providers/${provider.id}`, as("alice")), 404)).toBe("not_found");
    expect((await view("bob")).providers.map((p: { name: string }) => p.name)).toEqual(["OpenAI"]);
  });

  test("a person removes their own key, and only their own", async () => {
    const { provider } = await okJson(await call("POST", "/keys", as("bob"), { catalogId: "openai", key: BOB_KEY }));
    expect(await errorCode(await call("DELETE", `/keys/${provider.id}`, as("carol")), 404)).toBe("not_found");
    expect(await okJson(await call("DELETE", `/keys/${provider.id}`, as("bob")))).toEqual({ removed: true });
    expect((await view("bob")).providers).toEqual([]);
  });
});

describe("a personal key is a catalog service and nothing else (RF4)", () => {
  const stored = () => count("SELECT COUNT(*) AS n FROM model_providers WHERE owner IS NOT NULL");

  for (const extra of [{ baseUrl: "https://example.com/v1" }, { base_url: "https://example.com/v1" }, { api: "openai-chat" }, { name: "mine" }]) {
    test(`a body carrying ${Object.keys(extra)[0]} is 400 and nothing is stored`, async () => {
      expect(await errorCode(await call("POST", "/keys", as("bob"), { catalogId: "openai", key: BOB_KEY, ...extra }), 400)).toBe("bad_request");
      expect(stored()).toBe(0);
    });
  }

  test("a service not in the catalog, and a key that is not a key, are 400 and nothing is stored", async () => {
    expect(await errorCode(await call("POST", "/keys", as("bob"), { catalogId: "elsewhere", key: BOB_KEY }), 400)).toBe("bad_request");
    expect(await errorCode(await call("POST", "/keys", as("bob"), { catalogId: "openai", key: "two words" }), 400)).toBe("bad_request");
    expect(await errorCode(await call("POST", "/keys", as("bob"), { catalogId: "openai" }), 400)).toBe("bad_request");
    expect(stored()).toBe(0);
  });

  test("the address and style come from the catalog; a failed discovery never undoes the save", async () => {
    const saved = await okJson(await call("POST", "/keys", as("bob"), { catalogId: "anthropic", key: BOB_KEY }));
    expect(saved.provider).toMatchObject({ owner: "bob", baseUrl: "https://api.anthropic.com", api: "anthropic", remote: true });
    expect(typeof saved.discoveryError).toBe("string"); // the tests stay offline, so the cloud service cannot be asked
    expect(saved.discoveryError).not.toContain(BOB_KEY);
    expect(stored()).toBe(1);
  });

  test("a key may carry models typed by hand; a bad one is 400 and nothing is stored", async () => {
    expect(await errorCode(await call("POST", "/keys", as("bob"), { catalogId: "openai", key: BOB_KEY, manualModels: ["has space"] }), 400)).toBe("bad_request");
    expect(await errorCode(await call("POST", "/keys", as("bob"), { catalogId: "openai", key: BOB_KEY, manualModels: "gpt-x" }), 400)).toBe("bad_request");
    expect(stored()).toBe(0);
    const saved = await okJson(await call("POST", "/keys", as("bob"), { catalogId: "openai", key: BOB_KEY, manualModels: ["gpt-x"] }));
    expect(saved.provider).toMatchObject({ owner: "bob", baseUrl: "https://api.openai.com/v1", manualModels: ["gpt-x"], pickable: ["gpt-x"] });
    expect((await view("bob")).providers[0].pickable).toEqual(["gpt-x"]);
  });

  test("the owner changes a key's typed models with PATCH, without the key; it can then be picked for a role", async () => {
    const { provider } = await okJson(await call("POST", "/keys", as("bob"), { catalogId: "openai", key: BOB_KEY }));
    const keyBefore = r.srv.db.query("SELECT key_enc FROM model_providers WHERE id = ?").get(provider.id);
    const changed = await okJson(await call("PATCH", `/keys/${provider.id}`, as("bob"), { manualModels: ["gpt-x", "gpt-y"] }));
    expect(changed.provider).toMatchObject({ id: provider.id, manualModels: ["gpt-x", "gpt-y"], keyLast4: BOB_KEY.slice(-4) });
    expect(r.srv.db.query("SELECT key_enc FROM model_providers WHERE id = ?").get(provider.id)).toEqual(keyBefore);
    const roles = await okJson(await call("PUT", "/roles/default", as("bob"), { providerId: provider.id, model: "gpt-y", level: null }));
    expect(roles.roles.find((x: { slot: string }) => x.slot === "default").resolved).toMatchObject({ choice: { model: "gpt-y" }, provider: { name: "OpenAI" } });
  });

  test("PATCH of a key carries typed models only: a key, an address, a style or a bad list is 400 and nothing changes", async () => {
    const { provider } = await okJson(await call("POST", "/keys", as("bob"), { catalogId: "openai", key: BOB_KEY, manualModels: ["gpt-x"] }));
    const before = r.srv.db.query("SELECT * FROM model_providers WHERE id = ?").get(provider.id);
    for (const body of [
      { manualModels: ["gpt-y"], key: CAROL_KEY }, { manualModels: ["gpt-y"], baseUrl: "https://example.com/v1" },
      { manualModels: ["gpt-y"], base_url: "https://example.com/v1" }, { manualModels: ["gpt-y"], api: "anthropic" },
      { manualModels: ["has space"] }, { manualModels: "gpt-y" }, {}, null,
    ]) {
      expect(await errorCode(await call("PATCH", `/keys/${provider.id}`, as("bob"), body), 400), JSON.stringify(body)).toBe("bad_request");
    }
    expect(r.srv.db.query("SELECT * FROM model_providers WHERE id = ?").get(provider.id)).toEqual(before);
  });

  test("another person's key, an instance provider and a missing id answer PATCH alike, and nothing changes", async () => {
    const { provider } = await okJson(await call("POST", "/keys", as("bob"), { catalogId: "openai", key: BOB_KEY, manualModels: ["gpt-x"] }));
    const lan = (await okJson(await addLan(), 201)).provider;
    const answers: string[] = [];
    for (const [who, id] of [["carol", provider.id], ["alice", provider.id], ["alice", lan.id], ["bob", "nope"]]) {
      const res = await call("PATCH", `/keys/${id}`, as(who!), { manualModels: ["gpt-y"] });
      expect(res.status).toBe(404);
      answers.push(await res.text());
    }
    expect(new Set(answers).size).toBe(1);
    const removeAnswer = await call("DELETE", `/keys/${provider.id}`, as("carol"));
    expect(await removeAnswer.text()).toBe(answers[0]!); // the answer the other owner-checked key route gives
    expect((await view("bob")).providers.find((p: { owner: string | null }) => p.owner === "bob").manualModels).toEqual(["gpt-x"]);
    expect((await view("alice")).providers.find((p: { id: string }) => p.id === lan.id).manualModels).toEqual([]);
  });

  test("saving a key again for the same service replaces the key and keeps the provider", async () => {
    const first = await okJson(await call("POST", "/keys", as("bob"), { catalogId: "openai", key: BOB_KEY }));
    const second = await okJson(await call("POST", "/keys", as("bob"), { catalogId: "openai", key: "sk-live-bob-0123456789-ZZZZZZ" }));
    expect(second.provider.id).toBe(first.provider.id);
    expect(second.provider.keyLast4).toBe("ZZZZ");
  });
});

describe("a role names a provider the person may use (RF4)", () => {
  test("alice naming bob's key is 403, and nothing is stored", async () => {
    const { provider } = await okJson(await call("POST", "/keys", as("bob"), { catalogId: "openai", key: BOB_KEY }));
    expect(await errorCode(await call("PUT", "/roles/default", as("alice"), { providerId: provider.id, model: "gpt-x", level: null }), 403)).toBe("forbidden");
    expect(count("SELECT COUNT(*) AS n FROM model_roles")).toBe(0);
    const alice = await view("alice");
    expect(alice.roles.every((x: { own: unknown }) => x.own === null)).toBe(true);
  });

  test("a person sets a role on an instance provider or their own key, and clears it with a null body", async () => {
    const { provider } = await okJson(await addLan(), 201);
    const put = await okJson(await call("PUT", "/roles/vision", as("bob"), { providerId: provider.id, model: "model-two", level: "high" }));
    expect(put.roles.find((x: { slot: string }) => x.slot === "vision")).toMatchObject({
      own: { providerId: provider.id, model: "model-two", level: "high" }, resolved: { from: "you", provider: { name: "lan" } },
    });
    expect((await view("carol")).roles.find((x: { slot: string }) => x.slot === "vision").own).toBeNull(); // only bob's
    const cleared = await okJson(await call("PUT", "/roles/vision", as("bob"), null));
    expect(cleared.roles.find((x: { slot: string }) => x.slot === "vision")).toMatchObject({ own: null, resolved: null });
  });

  test("a level left out means the provider's own; a bad slot, level, model or field is 400", async () => {
    const { provider } = await okJson(await addLan(), 201);
    const put = await okJson(await call("PUT", "/roles/think", as("bob"), { providerId: provider.id, model: "model-one" }));
    expect(put.roles.find((x: { slot: string }) => x.slot === "think").own.level).toBeNull();
    for (const [slot, body] of [
      ["nothing", { providerId: provider.id, model: "m", level: null }],
      ["think", { providerId: provider.id, model: "m", level: "extreme" }],
      ["think", { providerId: provider.id, model: "m", level: "off" }],
      ["think", { providerId: provider.id, model: "has space", level: null }],
      ["think", { providerId: provider.id, model: "m", level: null, extra: 1 }],
      ["think", { model: "m", level: null }],
      ["think", "model-one"],
    ] as const) {
      expect(await errorCode(await call("PUT", `/roles/${slot}`, as("bob"), body), 400), JSON.stringify(body)).toBe("bad_request");
    }
  });

  test("an admin's default names only an instance provider; a member is not an admin", async () => {
    const { provider } = await okJson(await addLan(), 201);
    const bobs = await okJson(await call("POST", "/keys", as("alice"), { catalogId: "openai", key: BOB_KEY }));
    expect(await errorCode(await call("PUT", "/defaults/smol", as("alice"), { providerId: bobs.provider.id, model: "m", level: null }), 403)).toBe("forbidden");
    const set = await okJson(await call("PUT", "/defaults/smol", as("alice"), { providerId: provider.id, model: "model-one", level: null }));
    expect(set.defaults.find((d: { role: string }) => d.role === "smol")).toMatchObject({ choice: { model: "model-one" }, provider: { name: "lan" } });
    const cleared = await okJson(await call("PUT", "/defaults/smol", as("alice"), null));
    expect(cleared.defaults.find((d: { role: string }) => d.role === "smol").choice).toBeNull();
    expect(await errorCode(await call("PUT", "/defaults/current", as("alice"), null), 400)).toBe("bad_request"); // a default is for a role, not "current"
  });
});

describe("an agent token is not a person", () => {
  test("every /api/models route answers 403 needs_person", async () => {
    const agent = { Authorization: `Bearer ${createAgentToken(r.srv.db, "bobs-bot", "bob")}` };
    const routes: [string, string, unknown?][] = [
      ["GET", ""], ["POST", "/keys", { catalogId: "openai", key: BOB_KEY }], ["DELETE", "/keys/x"], ["PATCH", "/keys/x", { manualModels: [] }],
      ["POST", "/providers", { name: "x", baseUrl: fake.url, api: "openai-chat" }], ["PATCH", "/providers/x", {}], ["DELETE", "/providers/x"],
      ["POST", "/providers/x/refresh"], ["PUT", "/roles/default", null], ["PUT", "/defaults/default", null], ["POST", "/test/default"],
      ["PUT", "/tts", { providerId: null }], ["DELETE", "/tts"], ["PUT", "/tts/default", { providerId: null }], ["DELETE", "/tts/default"], ["POST", "/tts/test"],
      ["PUT", "/dictation", { providerId: null }], ["DELETE", "/dictation"], ["PUT", "/dictation/default", { providerId: null }], ["DELETE", "/dictation/default"], ["POST", "/dictation/test"],
    ];
    for (const [method, path, body] of routes) {
      expect(await errorCode(await call(method, path, agent, body), 403), `${method} ${path}`).toBe("needs_person");
    }
  });

  test("without a sign-in it is 401; a wrong method is 405 and a wrong path 404", async () => {
    expect((await fetch(`${r.app}/api/models`)).status).toBe(401);
    expect((await call("DELETE", "", as("bob"))).status).toBe(405);
    expect((await call("GET", "/nowhere", as("bob"))).status).toBe(404);
    expect((await call("PUT", "/keys", as("bob"), {})).status).toBe(405);
  });
});

describe("refreshing a provider's models", () => {
  test("an admin refreshes an instance provider against the provider; the list is kept", async () => {
    fake.setMode("html"); // saved without a list: the provider could not be read
    const { provider } = await okJson(await addLan(), 201);
    expect(provider.models).toEqual([]);
    fake.setMode("normal");
    expect(await okJson(await call("POST", `/providers/${provider.id}/refresh`, as("alice")))).toEqual({ models: MODEL_IDS });
    expect(fake.requests.at(-1)).toMatchObject({ method: "GET", path: "/models" });
    expect(fake.requests.at(-1)!.headers.authorization).toBe(`Bearer ${INSTANCE_KEY}`);
    expect((await view("bob")).providers[0].pickable).toEqual(MODEL_IDS);
  });

  test("a member refreshing an instance provider is 403 and the provider is not asked", async () => {
    const { provider } = await okJson(await addLan(), 201);
    fake.reset();
    expect(await errorCode(await call("POST", `/providers/${provider.id}/refresh`, as("bob")), 403)).toBe("forbidden");
    expect(fake.requests).toEqual([]);
  });

  test("the owner refreshes their own key and nobody else can; another's key answers as an id that is not there", async () => {
    const { provider } = await okJson(await call("POST", "/keys", as("bob"), { catalogId: "openai", key: BOB_KEY }));
    r.srv.db.query("UPDATE model_providers SET base_url = ? WHERE id = ?").run(fake.url, provider.id); // aim the cloud entry at the fake
    expect(await okJson(await call("POST", `/providers/${provider.id}/refresh`, as("bob")))).toEqual({ models: MODEL_IDS });
    const others: string[] = [];
    for (const who of ["alice", "carol"]) others.push(await (await call("POST", `/providers/${provider.id}/refresh`, as(who))).text());
    const missing = await call("POST", "/providers/nope/refresh", as("alice"));
    expect(missing.status).toBe(403);
    const missingText = await missing.text();
    expect(others).toEqual([missingText, missingText]);
    expect(await errorCode(await call("POST", `/providers/${provider.id}/refresh`, as("alice")), 403)).toBe("forbidden");
  });

  test("a provider that answers a web page is 502 naming it, and the stored list does not change", async () => {
    const { provider } = await okJson(await addLan(), 201);
    await okJson(await call("POST", `/providers/${provider.id}/refresh`, as("alice")));
    fake.setMode("html");
    const res = await call("POST", `/providers/${provider.id}/refresh`, as("alice"));
    expect(await errorCode(res, 502)).toBe("provider_error");
    expect((await view("alice")).providers[0].models).toEqual(MODEL_IDS);
  });
});

describe("saving discovers once, and a failed discovery never blocks the save", () => {
  test("a saved provider comes back with the models found, and the provider was asked once", async () => {
    const added = await okJson(await addLan(), 201);
    expect(added.discoveryError).toBeUndefined();
    expect(added.provider.models).toEqual(MODEL_IDS);
    expect(fake.requests.filter((q) => q.path === "/models")).toHaveLength(1);
    const patched = await okJson(await call("PATCH", `/providers/${added.provider.id}`, as("alice"), { name: "renamed" }));
    expect(patched.provider.models).toEqual(MODEL_IDS);
    expect(fake.requests.filter((q) => q.path === "/models")).toHaveLength(2);
  });

  test("a provider that answers a web page is saved, with discoveryError naming it", async () => {
    fake.setMode("html");
    const added = await okJson(await addLan(), 201);
    expect(added.provider).toMatchObject({ name: "lan", models: [] });
    expect(added.discoveryError).toContain("lan");
    expect((await view("alice")).providers.map((p: { name: string }) => p.name)).toEqual(["lan"]);
  });

  test("a gateway that echoes the key never gives it back in discoveryError", async () => {
    fake.setMode("error-echo");
    const added = await okJson(await addLan(), 201);
    expect(added.discoveryError).toContain("lan");
    expect(JSON.stringify(added)).not.toContain(INSTANCE_KEY);
  });

  test("a provider that is refused (400) is not saved and is not asked", async () => {
    expect(await errorCode(await call("POST", "/providers", as("alice"), { name: "bad name", baseUrl: fake.url, api: "openai-chat" }), 400)).toBe("bad_request");
    expect(fake.requests).toEqual([]);
    expect((await view("alice")).providers).toEqual([]);
  });
});

describe("testing a role", () => {
  test("asks the model the role comes to and answers its text and model", async () => {
    const { provider } = await okJson(await addLan(), 201);
    await okJson(await call("PUT", "/roles/default", as("bob"), { providerId: provider.id, model: "model-one", level: null }));
    fake.reset();
    expect(await okJson(await call("POST", "/test/default", as("bob")))).toEqual({ text: "Hello", model: "model-one" });
    expect(fake.requests.at(-1)).toMatchObject({ method: "POST", path: "/chat/completions" });
    expect(fake.requests.at(-1)!.body.model).toBe("model-one");
  });

  test("a browser that leaves mid-request stops the provider request and is not logged as an internal error", async () => {
    const { provider } = await okJson(await addLan(), 201);
    await okJson(await call("PUT", "/roles/default", as("bob"), { providerId: provider.id, model: "model-one", level: null }));
    fake.setMode("slow");
    const logged = spyOn(console, "error");
    try {
      const leave = new AbortController();
      const req = fetch(`${r.app}/api/models/test/default`, { method: "POST", headers: as("bob"), signal: leave.signal }).catch(() => null);
      while (fake.requests.length === 0) await Bun.sleep(10);
      leave.abort();
      await req;
      const deadline = Date.now() + 5000;
      while (fake.hungUp() === 0 && Date.now() < deadline) await Bun.sleep(10);
      expect(fake.hungUp()).toBe(1); // the server gave up on the provider at once, not at the time limit
      await Bun.sleep(100); // the server's answer to nobody is written after its request to the provider ends
      expect(logged.mock.calls.filter((c) => String(c[0]).includes("internal error"))).toEqual([]);
    } finally {
      logged.mockRestore();
    }
  });

  test("a role that comes to nothing is 409 no_model; a bad slot is 400", async () => {
    expect(await errorCode(await call("POST", "/test/smol", as("bob")), 409)).toBe("no_model");
    expect(await errorCode(await call("POST", "/test/nothing", as("bob")), 400)).toBe("bad_request");
  });

  test("a provider that fails is 502 naming it, with the key taken out of its words (RF3)", async () => {
    const { provider } = await okJson(await addLan(), 201);
    await okJson(await call("PUT", "/roles/default", as("bob"), { providerId: provider.id, model: "model-one", level: null }));
    fake.setMode("error-echo");
    const res = await call("POST", "/test/default", as("bob"));
    const text = await res.text();
    expect(res.status).toBe(502);
    expect(text).toContain("lan");
    expect(text).not.toContain(INSTANCE_KEY);
  });
});

describe("a key never appears in an answer", () => {
  test("not in any route's answer, success or failure", async () => {
    const seen: string[] = [];
    const take = async (res: Response) => {
      seen.push(await res.text());
      return JSON.parse(seen.at(-1)!);
    };
    const added = await take(await addLan());
    const id = added.provider.id;
    await take(await call("PATCH", `/providers/${id}`, as("alice"), { key: CAROL_KEY }));
    await take(await call("PATCH", `/providers/${id}`, as("alice"), { name: "renamed" }));
    await take(await call("GET", "", as("alice")));
    await take(await call("GET", "", as("bob")));
    const own = await take(await call("POST", "/keys", as("bob"), { catalogId: "openai", key: BOB_KEY }));
    await take(await call("POST", "/keys", as("bob"), { catalogId: "openai", key: BOB_KEY, baseUrl: "https://example.com" }));
    await take(await call("POST", "/keys", as("bob"), { catalogId: "nowhere", key: BOB_KEY }));
    await take(await call("POST", `/providers/${id}/refresh`, as("alice")));
    await take(await call("PUT", "/roles/default", as("bob"), { providerId: id, model: "model-one", level: null }));
    await take(await call("PUT", "/roles/default", as("alice"), { providerId: own.provider.id, model: "m", level: null }));
    await take(await call("PUT", "/defaults/default", as("alice"), { providerId: id, model: "model-one", level: null }));
    await take(await call("POST", "/test/default", as("bob")));
    fake.setMode("error-echo");
    await take(await call("POST", `/providers/${id}/refresh`, as("alice")));
    await take(await call("POST", "/test/default", as("bob")));
    await take(await call("PATCH", `/providers/${id}`, as("alice"), { key: CAROL_KEY }));
    fake.setMode("normal");
    await take(await call("DELETE", `/keys/${own.provider.id}`, as("bob")));
    await take(await call("DELETE", `/providers/${id}`, as("alice")));
    const all = seen.join("\n");
    expect(seen.length).toBeGreaterThan(15);
    for (const key of [INSTANCE_KEY, BOB_KEY, CAROL_KEY]) expect(all).not.toContain(key);
  });
});
