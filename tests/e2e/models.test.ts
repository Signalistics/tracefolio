// End-to-end: the Models page and the viewer's model picker in real headless Chrome, against the fake
// provider on this machine. An admin adds a provider, refreshes it, picks a model for a role via the
// searchable combobox and tests it; a member sees no admin sections and saves a cloud key that never
// comes back into the page; the picker in the viewer bar changes the person's current model (and the
// gallery header stays free of a picker); a removed provider's roles show their fallback; and the pages
// fit a phone's width.
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { fakeProvider } from "../support/fake-provider";
import { GATEWAY, publish, start, stop, type Running } from "../support/servers";

const WAIT_MS = 10_000;
setDefaultTimeout(60_000); // several browser round trips plus WAIT_MS of polling

const BOB_KEY = "sk-live-bob-0123456789-QRST";
const as = (name: string) => ({ ...GATEWAY, "Remote-User": name });

const fake = fakeProvider();
let r: Running;
let browser: Browser;

beforeAll(async () => {
  r = await start({ FOLIO_ADMINS: "alice" });
  browser = await puppeteer.launch({ executablePath: r.cfg.chromePath!, headless: true });
});

afterAll(async () => {
  await browser?.close();
  await stop(r);
  fake.stop();
});

afterEach(() => {
  r.srv.db.run("DELETE FROM model_roles");
  r.srv.db.run("DELETE FROM model_providers");
  fake.reset();
});

// A fresh tab signed in as `name` through the gateway. Identity goes on app-origin requests only, as the
// gateway adds it (see shell.test.ts for why not setExtraHTTPHeaders).
async function openAs(name: string, path: string, width?: number): Promise<Page> {
  const page = await browser.newPage();
  if (width !== undefined) await page.setViewport({ width, height: 844 });
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    if (req.isInterceptResolutionHandled()) return;
    const toApp = req.url().startsWith(`${r.app}/`);
    void req.continue(toApp ? { headers: { ...req.headers(), ...as(name) } } : undefined);
  });
  await page.goto(`${r.app}${path}`);
  return page;
}

async function callApi(name: string, method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${r.app}/api/models${path}`, {
    method,
    headers: body === undefined ? as(name) : { ...as(name), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  expect(res.ok, text).toBe(true);
  return JSON.parse(text);
}

const addProvider = async (name: string): Promise<string> =>
  (await callApi("alice", "POST", "/providers", { name, baseUrl: fake.url, api: "openai-chat" })).provider.id;

const visible = (page: Page, selector: string) => page.waitForSelector(`${selector}:not([hidden])`, { timeout: WAIT_MS });
const isHidden = (page: Page, selector: string) => page.$eval(selector, (e) => (e as HTMLElement).hidden);
const textOf = (page: Page, selector: string) => page.$eval(selector, (e) => e.textContent ?? "");
const waitForText = (page: Page, selector: string, want: string) =>
  page.waitForFunction((s, w) => document.querySelector(s)?.textContent?.includes(w), { timeout: WAIT_MS }, selector, want);

// Opens the combobox at `selector` and waits for its shared popover.
async function openCombo(page: Page, selector: string): Promise<void> {
  await page.waitForSelector(`${selector}:not([disabled])`, { timeout: WAIT_MS });
  await page.click(selector);
  await visible(page, "#folio-model-popover");
}

async function closeCombo(page: Page): Promise<void> {
  const open = await page.$eval("#folio-model-popover", (e) => !(e as HTMLElement).hidden).catch(() => false);
  if (open) await page.keyboard.press("Escape");
}

// Picks `model` in the combobox at `selector` ("" clears to "Not set"); with `provider`, only inside that
// provider's group.
async function chooseModel(page: Page, selector: string, model: string, provider?: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    await openCombo(page, selector);
    const clicked = await page.evaluate((m, p) => {
      const pop = document.getElementById("folio-model-popover");
      if (!pop || pop.hidden) return false;
      const btn = m === ""
        ? pop.querySelector<HTMLButtonElement>("button.combo-clear")
        : [...pop.querySelectorAll<HTMLButtonElement>("button.combo-option[data-model]")]
          .find((b) => b.dataset.model === m && (p === null || b.dataset.provider === p));
      if (!btn) return false;
      btn.click();
      return true;
    }, model, provider ?? null);
    if (clicked) return;
    await closeCombo(page);
    if (Date.now() > deadline) throw new Error(`no option ${model} (${provider ?? "any provider"}) in ${selector}`);
    await Bun.sleep(50);
  }
}

// Opens the combobox at `selector`, runs `fn` against the open popover, then closes it.
async function inspectCombo<T>(page: Page, selector: string, fn: () => Promise<T>): Promise<T> {
  await openCombo(page, selector);
  try {
    return await fn();
  } finally {
    await closeCombo(page);
  }
}

const popoverLabels = (page: Page) =>
  page.$$eval("#folio-model-popover button.combo-option .combo-option-name", (os) => os.map((o) => o.textContent ?? ""));

const popoverGroups = (page: Page) =>
  page.$$eval("#folio-model-popover .combo-group", (gs) => gs.map((g) => (g as HTMLElement).dataset.provider ?? ""));

const selectedLabel = (page: Page, selector: string) =>
  page.$eval(`${selector} .combo-label`, (e) => e.textContent ?? "");

type StoredRole = { model: string; level: string | null };

// The role row once it matches `want` (or as it is when WAIT_MS runs out): a change is saved after the
// page's request, so the test waits for it.
async function storedRole(owner: string, role: string, want: Partial<StoredRole>): Promise<StoredRole | null> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const row = r.srv.db.query("SELECT model, level FROM model_roles WHERE owner = ? AND role = ?").get(owner, role) as StoredRole | null;
    const matches = row !== null && Object.entries(want).every(([k, v]) => row[k as keyof StoredRole] === v);
    if (matches || Date.now() > deadline) return row;
    await Bun.sleep(50);
  }
}

// Whether the role row is gone once WAIT_MS allows (a clear is saved after the page's request).
async function roleCleared(owner: string, role: string): Promise<boolean> {
  const deadline = Date.now() + WAIT_MS;
  const row = () => r.srv.db.query("SELECT 1 FROM model_roles WHERE owner = ? AND role = ?").get(owner, role);
  while (row() !== null && Date.now() < deadline) await Bun.sleep(50);
  return row() === null;
}

const role = (slot: string) => `#folio-roles [data-slot="${slot}"]`;
const fitsWidth = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

describe("the Models page", () => {
  test("an admin adds a provider, refreshes it, sets default and a default for everyone, and Test shows ready", async () => {
    const page = await openAs("alice", "/models");
    try {
      expect(await page.title()).toBe("Models · TraceFolio");
      await visible(page, "#folio-providers-section");
      await visible(page, "#folio-defaults-section");
      expect(await isHidden(page, "#folio-models-empty")).toBe(false);
      expect(await isHidden(page, "#folio-provider-drawer")).toBe(true);
      await page.click("#folio-models-empty-action");
      await visible(page, "#folio-provider-drawer");
      expect(await textOf(page, "#folio-provider-name-hint")).toStartWith("1 to 64 characters: lowercase letters a to z");
      await page.type("#folio-provider-name", "lan");
      await page.type("#folio-provider-url", fake.url);
      await page.select("#folio-provider-api", "openai-chat");
      await page.click("#folio-provider-form button[type=submit]");
      await waitForText(page, "#folio-providers", "lan");
      await waitForText(page, "#folio-providers", "2 models");
      expect(await isHidden(page, "#folio-models-empty")).toBe(true);
      expect(await isHidden(page, "#folio-provider-drawer")).toBe(true);

      fake.reset();
      await page.click('#folio-providers button[data-action="refresh"]');
      await waitForText(page, "#folio-provider-note", "2 models found.");
      expect(fake.requests.at(-1)).toMatchObject({ method: "GET", path: "/models" });

      await chooseModel(page, `${role("default")} .model-select`, "model-one");
      expect(await storedRole("alice", "default", { model: "model-one" })).toEqual({ model: "model-one", level: null });
      await page.waitForFunction((s) => (document.querySelector(s) as HTMLSelectElement | null)?.disabled === false, { timeout: WAIT_MS }, `${role("default")} .level-select`);
      await page.select(`${role("default")} .level-select`, "high");
      expect(await storedRole("alice", "default", { level: "high" })).toEqual({ model: "model-one", level: "high" });

      await chooseModel(page, '#folio-defaults [data-role="smol"] .model-select', "model-two");
      expect((await storedRole("", "smol", { model: "model-two" }))?.model).toBe("model-two");

      fake.reset();
      await page.click(`${role("default")} button.role-test`);
      await waitForText(page, `${role("default")} .role-answer`, "Ready");
      expect(fake.requests.at(-1)).toMatchObject({ method: "POST", path: "/chat/completions" });
      expect(fake.requests.at(-1)!.body.model).toBe("model-one");

      // Edit opens the drawer with the provider's values; saving renames it.
      await page.click('#folio-providers button[data-action="edit"]');
      await visible(page, "#folio-provider-drawer");
      expect(await page.$eval("#folio-provider-name", (e) => (e as HTMLInputElement).value)).toBe("lan");
      await page.$eval("#folio-provider-name", (e) => ((e as HTMLInputElement).value = ""));
      await page.type("#folio-provider-name", "gateway");
      await page.click("#folio-provider-form button[type=submit]");
      await waitForText(page, "#folio-providers", "gateway");
      expect(await textOf(page, "#folio-providers")).not.toContain("lan");
    } finally {
      await page.close();
    }
  });

  test("a member sees no admin sections, and a saved cloud key shows only its last four", async () => {
    await addProvider("lan");
    const page = await openAs("bob", "/models");
    try {
      await visible(page, "#folio-keys-section");
      await page.waitForFunction(() => document.querySelector("#folio-models-status")?.hasAttribute("hidden"), { timeout: WAIT_MS });
      expect(await isHidden(page, "#folio-providers-section")).toBe(true);
      expect(await isHidden(page, "#folio-defaults-section")).toBe(true);

      await page.click("#folio-key-toggle");
      await visible(page, "#folio-key-drawer");
      await page.select("#folio-key-service", "openai");
      await page.type("#folio-key-value", BOB_KEY);
      await page.type("#folio-key-models", "gpt-typed");
      await page.click("#folio-key-add button[type=submit]");
      await waitForText(page, "#folio-keys", `…${BOB_KEY.slice(-4)}`);
      expect(await textOf(page, "#folio-keys")).toContain("OpenAI");
      expect(await textOf(page, "#folio-keys")).toContain("1 model");
      const groups = await inspectCombo(page, `${role("default")} .model-select`, () => popoverGroups(page));
      expect(groups).toContain("OpenAI");
      expect(await page.$eval("#folio-key-models", (e) => (e as HTMLTextAreaElement).value)).toBe("");
      await visible(page, "#folio-key-note"); // offline: the cloud service could not be asked for its models
      expect(await page.$eval("#folio-key-value", (e) => (e as HTMLInputElement).value)).toBe("");
      expect(await page.evaluate(() => document.body.innerHTML)).not.toContain(BOB_KEY);
      expect(await page.evaluate(() => document.body.innerHTML)).not.toContain(BOB_KEY.slice(0, -4));

      await page.click('#folio-keys button[data-action="remove"]');
      await page.waitForFunction(() => !document.querySelector("#folio-keys")?.textContent?.includes("OpenAI"), { timeout: WAIT_MS });
      expect((r.srv.db.query("SELECT COUNT(*) AS n FROM model_providers WHERE owner = 'bob'").get() as { n: number }).n).toBe(0);
    } finally {
      await page.close();
    }
  });

  test("when a service will not list models for a key, a model typed by hand can be picked for a role", async () => {
    const { provider } = await callApi("bob", "POST", "/keys", { catalogId: "openai", key: BOB_KEY });
    r.srv.db.query("UPDATE model_providers SET base_url = ? WHERE id = ?").run(fake.url, provider.id); // aim the cloud entry at the fake
    const sealed = () => r.srv.db.query("SELECT key_enc FROM model_providers WHERE id = ?").get(provider.id);
    const keyBefore = sealed();
    fake.setMode("html"); // the service answers a web page, not a model list
    const page = await openAs("bob", "/models");
    try {
      await waitForText(page, "#folio-keys", "0 models");
      await page.click('#folio-keys button[data-action="refresh"]');
      await visible(page, "#folio-key-note");
      await page.waitForFunction(() => document.querySelector("#folio-key-note")?.classList.contains("error"), { timeout: WAIT_MS });
      expect(await textOf(page, "#folio-key-note")).toContain("OpenAI");

      await page.click('#folio-keys button[data-action="edit"]');
      await visible(page, "#folio-key-drawer");
      expect(await textOf(page, "#folio-key-form-title")).toBe("Models for OpenAI");
      expect(await isHidden(page, "#folio-key-fields")).toBe(true);
      await page.type("#folio-key-models", "typed-model");
      await page.click("#folio-key-add button[type=submit]");
      await waitForText(page, "#folio-keys", "1 model");
      expect(r.srv.db.query("SELECT manual_models FROM model_providers WHERE id = ?").get(provider.id)).toEqual({ manual_models: JSON.stringify(["typed-model"]) });
      expect(sealed()).toEqual(keyBefore);
      expect(await textOf(page, "#folio-key-form-title")).toBe("Add a key");
      expect(await isHidden(page, "#folio-key-fields")).toBe(false);
      expect(await isHidden(page, "#folio-key-drawer")).toBe(true);

      await chooseModel(page, `${role("default")} .model-select`, "typed-model", "OpenAI");
      expect(await storedRole("bob", "default", { model: "typed-model" })).toEqual({ model: "typed-model", level: null });
    } finally {
      await page.close();
    }
  });

  test("a role on a removed provider shows its fallback, not a broken entry (RF2)", async () => {
    const lan = await addProvider("lan");
    const lan2 = await addProvider("lan2");
    await callApi("alice", "PUT", "/defaults/default", { providerId: lan, model: "model-one", level: null });
    await callApi("bob", "PUT", "/roles/smol", { providerId: lan2, model: "model-two", level: null });

    const admin = await openAs("alice", "/models");
    try {
      await waitForText(admin, "#folio-providers", "lan2");
      await admin.$$eval("#folio-providers li", (rows) => {
        const row = rows.find((li) => li.textContent?.includes("lan2"))!;
        (row.querySelector('button[data-action="remove"]') as HTMLButtonElement).click();
      });
      await admin.waitForFunction(() => !document.querySelector("#folio-providers")?.textContent?.includes("lan2"), { timeout: WAIT_MS });
    } finally {
      await admin.close();
    }

    const page = await openAs("bob", "/models");
    try {
      await waitForText(page, `${role("smol")} .role-note`, "model-one");
      expect(await textOf(page, `${role("smol")} .role-note`)).toContain("from the admin's defaults");
      expect(await selectedLabel(page, `${role("smol")} .model-select`)).toBe("Not set");
      const groups = await inspectCombo(page, `${role("smol")} .model-select`, () => popoverGroups(page));
      expect(groups).not.toContain("lan2");
    } finally {
      await page.close();
    }
  });
});

describe("changing and refusing on the Models page", () => {
  test("a refused save shows the stored choice again, and Not set clears a role", async () => {
    const lan = await addProvider("lan");
    const lan2 = await addProvider("lan2");
    await callApi("bob", "PUT", "/roles/smol", { providerId: lan, model: "model-one", level: null });
    const page = await openAs("bob", "/models");
    try {
      await page.waitForSelector(`${role("smol")} .model-select`, { timeout: WAIT_MS });
      await callApi("alice", "DELETE", `/providers/${lan2}`); // the page still offers it
      await chooseModel(page, `${role("smol")} .model-select`, "model-two", "lan2");
      await visible(page, `${role("smol")} .role-answer`);
      expect(await page.$eval(`${role("smol")} .role-answer`, (e) => e.classList.contains("error"))).toBe(true);
      expect(await selectedLabel(page, `${role("smol")} .model-select`)).toBe("model-one");
      expect(await storedRole("bob", "smol", {})).toEqual({ model: "model-one", level: null });

      await chooseModel(page, `${role("smol")} .model-select`, "");
      expect(await roleCleared("bob", "smol")).toBe(true);
      expect(r.srv.db.query("SELECT COUNT(*) AS n FROM model_roles WHERE owner = 'bob'").get()).toEqual({ n: 0 });
      await waitForText(page, `${role("smol")} .role-note`, "Not set");
    } finally {
      await page.close();
    }

    const lan3 = await addProvider("lan3");
    const admin = await openAs("alice", "/models");
    try {
      await admin.waitForSelector('#folio-defaults [data-role="think"] .model-select', { timeout: WAIT_MS });
      await callApi("alice", "DELETE", `/providers/${lan3}`);
      await chooseModel(admin, '#folio-defaults [data-role="think"] .model-select', "model-one", "lan3");
      await visible(admin, "#folio-defaults-error");
      expect(await selectedLabel(admin, '#folio-defaults [data-role="think"] .model-select')).toBe("Not set");
      expect(r.srv.db.query("SELECT COUNT(*) AS n FROM model_roles WHERE owner = '' AND role = 'think'").get()).toEqual({ n: 0 });
    } finally {
      await admin.close();
    }
  });

  test("a role's combobox search narrows its models, and a pick from the narrowed list saves", async () => {
    await addProvider("lan");
    const page = await openAs("bob", "/models");
    try {
      await openCombo(page, `${role("vision")} .model-select`);
      await page.type("#folio-model-popover .model-search", "two");
      expect(await popoverLabels(page)).toEqual(["Not set", "model-two"]);
      await page.click('#folio-model-popover button.combo-option[data-model="model-two"]');
      expect(await storedRole("bob", "vision", { model: "model-two" })).toEqual({ model: "model-two", level: null });
    } finally {
      await page.close();
    }
  });

  test("the defaults offer the instance's providers, never the admin's own key", async () => {
    await addProvider("lan");
    await callApi("alice", "POST", "/keys", { catalogId: "openai", key: BOB_KEY, manualModels: ["gpt-x"] });
    const page = await openAs("alice", "/models");
    try {
      const ownLabels = await inspectCombo(page, `${role("default")} .model-select`, () => popoverLabels(page));
      expect(ownLabels).toContain("gpt-x"); // a role of her own may use it
      const groups = await inspectCombo(page, '#folio-defaults [data-role="default"] .model-select', () => popoverGroups(page));
      expect(groups).toEqual(["lan"]);
    } finally {
      await page.close();
    }
  });

  test("Edit removes a provider's saved key, and models are typed one per line", async () => {
    await callApi("alice", "POST", "/providers", { name: "lan", baseUrl: fake.url, api: "openai-chat", key: "sk-inst-0123456789-WXYZ" });
    const page = await openAs("alice", "/models");
    try {
      await waitForText(page, "#folio-providers", "key …WXYZ");
      expect(await isHidden(page, "#folio-provider-forget-row")).toBe(true);
      // Cancel closes the drawer and resets the form back to adding a provider.
      await page.click('#folio-providers button[data-action="edit"]');
      await visible(page, "#folio-provider-drawer");
      expect(await textOf(page, "#folio-provider-form-title")).toBe("Change lan");
      await page.click("#folio-provider-cancel");
      expect(await isHidden(page, "#folio-provider-drawer")).toBe(true);
      expect(await textOf(page, "#folio-provider-form-title")).toBe("Add a provider");
      expect(await page.$eval("#folio-provider-name", (e) => (e as HTMLInputElement).value)).toBe("");
      expect(await isHidden(page, "#folio-provider-forget-row")).toBe(true);

      await page.click('#folio-providers button[data-action="edit"]');
      await visible(page, "#folio-provider-forget-row");

      // A line with a space in it is one model id, which the server refuses; nothing is saved.
      await page.type("#folio-provider-models", "typed-one\nmy model");
      await page.click("#folio-provider-form button[type=submit]");
      await visible(page, "#folio-provider-error");
      expect(await textOf(page, "#folio-provider-error")).not.toBe("");
      expect(r.srv.db.query("SELECT manual_models FROM model_providers").get()).toEqual({ manual_models: "[]" });

      await page.$eval("#folio-provider-models", (e) => ((e as HTMLTextAreaElement).value = "typed-one\n\n  typed-two  \n"));
      await page.click("#folio-provider-forget");
      await page.click("#folio-provider-form button[type=submit]");
      await waitForText(page, "#folio-providers", "no key");
      expect(r.srv.db.query("SELECT key_enc, manual_models FROM model_providers").get()).toEqual({
        key_enc: null, manual_models: JSON.stringify(["typed-one", "typed-two"]),
      });
    } finally {
      await page.close();
    }
  });
});

describe("the model picker", () => {
  test("the viewer picker changes current, the change survives a reload, and the gallery header has no picker", async () => {
    const lan = await addProvider("lan");
    await callApi("alice", "PUT", "/defaults/default", { providerId: lan, model: "model-one", level: null });
    await callApi("bob", "POST", "/keys", { catalogId: "openai", key: BOB_KEY, manualModels: ["gpt-x"] });

    const gallery = await openAs("bob", "/");
    try {
      await gallery.waitForSelector("#folio-search", { timeout: WAIT_MS });
      expect(await gallery.$("#folio-picker")).toBeNull();
    } finally {
      await gallery.close();
    }

    const id = await publish(r, "<title>Picked</title><p>p</p>", {}, {}, as("bob"));
    const viewer = await openAs("bob", `/a/${id}`);
    try {
      await visible(viewer, "#folio-picker");
      await viewer.waitForSelector("#folio-bar #folio-picker .combo-trigger", { timeout: WAIT_MS });
      expect(await selectedLabel(viewer, "#folio-picker .combo-trigger")).toBe("model-one");
      const remoteFlags = await inspectCombo(viewer, "#folio-picker .combo-trigger", () =>
        viewer.$$eval("#folio-model-popover button.combo-option[data-model]", (bs) =>
          Object.fromEntries(bs.map((b) => [(b as HTMLElement).dataset.model!, b.querySelector(".badge")?.textContent === "remote"])),
        ),
      );
      expect(remoteFlags["gpt-x"]).toBe(true);
      expect(remoteFlags["model-two"]).toBe(false);

      await chooseModel(viewer, "#folio-picker .combo-trigger", "model-two");
      expect((await storedRole("bob", "current", { model: "model-two" }))?.model).toBe("model-two");
      await viewer.reload();
      await viewer.waitForSelector("#folio-bar #folio-picker .combo-trigger", { timeout: WAIT_MS });
      expect(await selectedLabel(viewer, "#folio-picker .combo-trigger")).toBe("model-two");
    } finally {
      await viewer.close();
    }
  });

  test("a pick in the picker stores current with no level, whatever level the current model had (F4)", async () => {
    const lan = await addProvider("lan");
    const id = await publish(r, "<title>Level</title><p>l</p>", {}, {}, as("bob"));
    // Inherited: current comes to the admin's default, at level high, which bob never set.
    await callApi("alice", "PUT", "/defaults/default", { providerId: lan, model: "model-one", level: "high" });
    const inherited = await openAs("bob", `/a/${id}`);
    try {
      await inherited.waitForSelector("#folio-picker .combo-trigger", { timeout: WAIT_MS });
      await chooseModel(inherited, "#folio-picker .combo-trigger", "model-two");
      expect(await storedRole("bob", "current", { model: "model-two" })).toEqual({ model: "model-two", level: null });
    } finally {
      await inherited.close();
    }

    // Own: bob's current is set at level high on the Models page; the picker's pick still has none.
    await callApi("bob", "PUT", "/roles/current", { providerId: lan, model: "model-one", level: "high" });
    const own = await openAs("bob", `/a/${id}`);
    try {
      await own.waitForSelector("#folio-picker .combo-trigger", { timeout: WAIT_MS });
      expect(await selectedLabel(own, "#folio-picker .combo-trigger")).toBe("model-one");
      await chooseModel(own, "#folio-picker .combo-trigger", "model-two");
      expect(await storedRole("bob", "current", { model: "model-two" })).toEqual({ model: "model-two", level: null });
    } finally {
      await own.close();
    }
  });

  test("typing in the picker's popover search narrows its models, and a pick from the narrowed list saves", async () => {
    const lan = (await callApi("alice", "POST", "/providers", { name: "lan", baseUrl: fake.url, api: "openai-chat", manualModels: ["other-x"] })).provider.id;
    await callApi("alice", "PUT", "/defaults/default", { providerId: lan, model: "model-one", level: null });
    const id = await publish(r, "<title>Search</title><p>s</p>", {}, {}, as("bob"));
    const page = await openAs("bob", `/a/${id}`);
    const search = "#folio-model-popover .model-search";
    const retype = async (text: string) => {
      await page.$eval(search, (e) => ((e as HTMLInputElement).value = ""));
      await page.type(search, text);
    };
    try {
      await openCombo(page, "#folio-picker .combo-trigger");
      expect(await popoverLabels(page)).toEqual(["model-one", "model-two", "other-x"]);
      await retype("two"); // the chosen model stays so the current pick remains visible
      expect(await popoverLabels(page)).toEqual(["model-one", "model-two"]);
      await retype("nothing-like-it");
      expect(await popoverLabels(page)).toEqual(["model-one"]);
      await retype("other");
      expect(await popoverLabels(page)).toEqual(["model-one", "other-x"]);
      await page.click('#folio-model-popover button.combo-option[data-model="other-x"]');
      expect(await storedRole("bob", "current", { model: "other-x" })).toEqual({ model: "other-x", level: null });
    } finally {
      await page.close();
    }
  });

  test("with no model to pick, the picker stays out of the way", async () => {
    const id = await publish(r, "<title>None</title><p>n</p>", {}, {}, as("bob"));
    const page = await openAs("bob", `/a/${id}`);
    try {
      await page.waitForNetworkIdle({ idleTime: 300, timeout: WAIT_MS }); // the picker has had its answer from /api/models
      expect(await isHidden(page, "#folio-picker")).toBe(true);
      expect(await page.$("#folio-picker .combo-trigger")).toBeNull();
    } finally {
      await page.close();
    }
  });
});

describe("phone width", () => {
  test("at 390 px the Models page, the gallery and the viewer bar have no sideways scroll", async () => {
    // A long model name, as gateways list them, must not widen a trigger past the screen.
    const long = `vendor/${"long-model-name-".repeat(5)}instruct`;
    const lan = (await callApi("alice", "POST", "/providers", { name: "lan", baseUrl: fake.url, api: "openai-chat", manualModels: [long] })).provider.id;
    await callApi("alice", "PUT", "/roles/think", { providerId: lan, model: long, level: null });
    await callApi("alice", "PUT", "/defaults/default", { providerId: lan, model: "model-one", level: null });
    const id = await publish(r, "<title>Narrow</title><p>n</p>", {}, {}, as("alice"));
    for (const [path, ready] of [["/models", "#folio-roles li"], ["/", ".card"], [`/a/${id}`, "#folio-picker .combo-trigger"]] as const) {
      const page = await openAs("alice", path, 390);
      try {
        await page.waitForSelector(ready, { timeout: WAIT_MS });
        expect(await fitsWidth(page), path).toBe(true);
      } finally {
        await page.close();
      }
    }
  });
});
