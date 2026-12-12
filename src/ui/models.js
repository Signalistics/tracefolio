// The Models page: the model each of the person's roles uses, their own cloud keys, and for admins the
// instance's providers and the default roles for everyone. Display only: the lists, the levels and API
// styles offered, the provider name's hint, what a role falls back to and every "remote" mark are
// /api/models's answer, read again after each change; the server decides what may be saved, and its
// messages are shown as they are.
// A key is typed into a password field, sent once and never shown: the lists show its last four.
import { SESSION_EXPIRED, api, signInAgainLink, whenSignedOut } from "./api.js";
import { el } from "./dom.js";
import { mountNav } from "./nav.js";
import { closePopover, createModelCombobox } from "./picker.js";

// Words for the values the API gives; a value without words here is shown as it is.
const SLOT_LABELS = {
  default: "Default", smol: "Quick (smol)", think: "Thinking", vision: "Vision", comments: "Comments",
  current: "Current (the picker in the viewer bar)",
};
const LEVEL_LABELS = { low: "Thinking low", medium: "Thinking medium", high: "Thinking high" };
const STYLE_LABELS = { "openai-chat": "OpenAI Chat Completions", "openai-responses": "OpenAI Responses", anthropic: "Anthropic Messages" };
const FROM_LABELS = {
  you: "your choice", admin: "from the admin's defaults", "your-default": "from your default", "admin-default": "from the admin's defaults",
};
const words = (labels, value) => labels[value] ?? value;

const $ = (id) => document.getElementById(id);
const status = $("folio-models-status");
const emptyCallout = $("folio-models-empty");
const emptyText = $("folio-models-empty-text");
const emptyAction = $("folio-models-empty-action");
const roleList = $("folio-roles");
const keyList = $("folio-keys");
const keyToggle = $("folio-key-toggle");
const keyDrawer = $("folio-key-drawer");
const keyForm = $("folio-key-add");
const keyFormTitle = $("folio-key-form-title");
const keyFields = $("folio-key-fields");
const keyService = $("folio-key-service");
const keyField = $("folio-key-value");
const keyModels = $("folio-key-models");
const keyError = $("folio-key-error");
const keyCancel = $("folio-key-cancel");
const keyNote = $("folio-key-note");
const providersSection = $("folio-providers-section");
const providerList = $("folio-providers");
const providerToggle = $("folio-provider-toggle");
const providerDrawer = $("folio-provider-drawer");
const providerNote = $("folio-provider-note");
const providerForm = $("folio-provider-form");
const providerFormTitle = $("folio-provider-form-title");
const providerName = $("folio-provider-name");
const providerNameHint = $("folio-provider-name-hint");
const providerUrl = $("folio-provider-url");
const providerApi = $("folio-provider-api");
const providerKey = $("folio-provider-key");
const forgetRow = $("folio-provider-forget-row");
const forgetKey = $("folio-provider-forget");
const providerModels = $("folio-provider-models");
const providerError = $("folio-provider-error");
const providerCancel = $("folio-provider-cancel");
const defaultsSection = $("folio-defaults-section");
const defaultList = $("folio-defaults");
const defaultsError = $("folio-defaults-error");
const ttsResolved = $("folio-tts-resolved");
const ttsForm = $("folio-tts-form");
const ttsProvider = $("folio-tts-provider");
const ttsModel = $("folio-tts-model");
const ttsModelsList = $("folio-tts-models");
const ttsStatus = $("folio-tts-status");
const ttsClear = $("folio-tts-clear");
const ttsTest = $("folio-tts-test");
const ttsDefaultWrap = $("folio-tts-default-wrap");
const ttsDefaultForm = $("folio-tts-default-form");
const ttsDefaultProvider = $("folio-tts-default-provider");
const ttsDefaultModel = $("folio-tts-default-model");
const ttsDefaultModelsList = $("folio-tts-default-models");
const ttsDefaultStatus = $("folio-tts-default-status");
const ttsDefaultClear = $("folio-tts-default-clear");
const TTS_VOICE_NAMES = ["warm", "clear", "bright", "deep"];
const dictationResolved = $("folio-dictation-resolved");
const dictationForm = $("folio-dictation-form");
const dictationProvider = $("folio-dictation-provider");
const dictationModel = $("folio-dictation-model");
const dictationModelsList = $("folio-dictation-models");
const dictationLanguage = $("folio-dictation-language");
const dictationStatus = $("folio-dictation-status");
const dictationClear = $("folio-dictation-clear");
const dictationTest = $("folio-dictation-test");
const dictationDefaultWrap = $("folio-dictation-default-wrap");
const dictationDefaultForm = $("folio-dictation-default-form");
const dictationDefaultProvider = $("folio-dictation-default-provider");
const dictationDefaultModel = $("folio-dictation-default-model");
const dictationDefaultModelsList = $("folio-dictation-default-models");
const dictationDefaultLanguage = $("folio-dictation-default-language");
const dictationDefaultStatus = $("folio-dictation-default-status");
const dictationDefaultClear = $("folio-dictation-default-clear");

let view = null; // GET /api/models

function say(node, message) {
  node.textContent = message;
  node.hidden = message === "";
}

function button(label, action, extra = "") {
  const b = el("button", extra ? `button small ${extra}` : "button small plain", label);
  b.type = "button";
  b.dataset.action = action;
  return b;
}

// The models typed into a textarea, one per line: blank lines left out; the server judges each line.
const typedModels = (textarea) => textarea.value.split(/\r?\n/).map((m) => m.trim()).filter((m) => m !== "");

// A collapsible drawer form that adds by default and, after Edit on a row, edits that row's item until
// saved or cancelled.
function editForm({ drawer, toggle, form, title, cancel, error, focusAdd, fill, clear }) {
  const adding = title.textContent;
  let item = null;
  const stop = () => {
    item = null;
    form.reset();
    title.textContent = adding;
    say(error, "");
    clear();
    drawer.hidden = true;
  };
  const openAdd = () => {
    if (!drawer.hidden && item === null) {
      stop();
      return;
    }
    item = null;
    form.reset();
    title.textContent = adding;
    say(error, "");
    clear();
    drawer.hidden = false;
    focusAdd().focus();
  };
  toggle.addEventListener("click", openAdd);
  cancel.addEventListener("click", stop);
  return {
    editing: () => item,
    openAdd() {
      if (drawer.hidden || item !== null) openAdd();
      else focusAdd().focus();
      drawer.scrollIntoView({ behavior: "smooth", block: "nearest" });
    },
    start(next, heading) {
      item = next;
      title.textContent = heading;
      say(error, "");
      drawer.hidden = false;
      fill(next);
    },
    stop,
  };
}

const remoteMark = () => {
  const mark = el("span", "badge", "remote");
  mark.title = "Requests to this provider leave this network";
  return mark;
};

const modelCount = (n) => (n === 1 ? "1 model" : `${n} models`);
const keyText = (p) => (p.keyLast4 ? `key …${p.keyLast4}` : p.hasKey ? "key saved" : "no key");

// What a role comes to and where that comes from, as the API resolved it.
function resolvedText(resolved) {
  if (resolved === null) return "Not set, and there is no default to fall back on.";
  const level = resolved.choice.level === null ? "" : ` · ${words(LEVEL_LABELS, resolved.choice.level)}`;
  return `${resolved.provider.name} · ${resolved.choice.model}${level}, ${words(FROM_LABELS, resolved.from)}`;
}

// Runs one change with `controls` disabled, then reads the page's state again. A refusal shows the
// server's message in `message` and gives the controls back.
async function change(controls, message, request) {
  const before = controls.map((c) => c.disabled);
  for (const c of controls) c.disabled = true;
  say(message, "");
  try {
    const result = await request();
    await reload();
    return result;
  } catch (err) {
    if (err.code !== SESSION_EXPIRED) {
      message.classList.add("error");
      say(message, err.message);
    }
    controls.forEach((c, i) => (c.disabled = before[i]));
    return null;
  }
}

// The searchable model combobox and thinking-level select for one role. `save` gets the choice they
// make, or null when "Not set" is picked, and the controls to hold while it is saved; it answers null
// when the change was refused, and the controls then show the stored choice again.
function choiceControls(name, providers, chosen, save) {
  let selected = chosen;

  const level = el("select", "field level-select");
  level.setAttribute("aria-label", `Thinking level for ${name}`);
  for (const value of ["", ...view.levels]) {
    const option = el("option", "", value === "" ? "Provider's own level" : words(LEVEL_LABELS, value));
    option.value = value;
    option.selected = value === (chosen?.level ?? "");
    level.append(option);
  }
  level.disabled = chosen === null;

  const send = async (picked) => {
    const body = picked === null ? null : { ...picked, level: level.value === "" ? null : level.value };
    const saved = await save(body, [combo.trigger, level]);
    if (saved === null) {
      combo.setState(providers, selected);
      level.value = selected?.level ?? "";
    }
  };

  const combo = createModelCombobox({
    providers,
    chosen,
    empty: "Not set",
    label: `Model for ${name}`,
    onSelect: (picked) => void send(picked),
  });

  level.addEventListener("change", () => {
    if (selected === null) return;
    void send({ providerId: selected.providerId, model: selected.model });
  });

  return [combo.trigger, level];
}

// ---- your models ----

function roleRow(r) {
  const name = words(SLOT_LABELS, r.slot);
  const li = el("li", "row role-row");
  li.dataset.slot = r.slot;
  const text = el("div", "row-text");
  const title = el("div", "row-title");
  title.append(el("span", "", name));
  if (r.resolved?.provider.remote) title.append(remoteMark());
  text.append(title, el("span", "muted role-note", resolvedText(r.resolved)));
  const answer = el("p", "role-answer");
  answer.setAttribute("role", "status");
  answer.hidden = true;
  const controls = el("div", "row-controls choice-controls");
  const save = (choice, held) =>
    change(held, answer, () => api(`/api/models/roles/${encodeURIComponent(r.slot)}`, { method: "PUT", body: choice }));
  const test = el("button", "button small role-test", "Test");
  test.type = "button";
  test.dataset.action = "test";
  test.addEventListener("click", async () => {
    test.disabled = true;
    answer.classList.remove("error");
    say(answer, "Asking…");
    try {
      const reply = await api(`/api/models/test/${encodeURIComponent(r.slot)}`, { method: "POST" });
      say(answer, `Ready: ${reply.model} answered “${reply.text}”`);
    } catch (err) {
      if (err.code === SESSION_EXPIRED) return say(answer, "");
      answer.classList.add("error");
      say(answer, err.message);
    } finally {
      test.disabled = false;
    }
  });
  controls.append(...choiceControls(name, view.providers, r.own, save), test);
  li.append(text, controls, answer);
  return li;
}

// ---- your cloud keys ----

function keyRow(p) {
  const li = el("li", "row");
  const text = el("div", "row-text");
  const title = el("div", "row-title");
  title.append(el("span", "", p.name), remoteMark());
  text.append(title, el("span", "muted mono", `${keyText(p)} · ${modelCount(p.pickable.length)}`));
  const controls = el("div", "row-controls");
  const refresh = button("Refresh models", "refresh");
  refresh.addEventListener("click", () => refreshModels(p, refresh, keyNote));
  const edit = button("Edit models", "edit");
  edit.addEventListener("click", () => keyEdit.start(p, `Models for ${p.name}`));
  const remove = button("Remove", "remove", "plain danger");
  remove.addEventListener("click", async () => {
    const done = await change([remove], keyNote, () => api(`/api/models/keys/${encodeURIComponent(p.id)}`, { method: "DELETE" }));
    if (done !== null && keyEdit.editing()?.id === p.id) keyEdit.stop();
  });
  controls.append(refresh, edit, remove);
  li.append(text, controls);
  return li;
}

async function refreshModels(p, control, note) {
  const result = await change([control], note, () => api(`/api/models/providers/${encodeURIComponent(p.id)}/refresh`, { method: "POST" }));
  if (result !== null) {
    note.classList.remove("error");
    say(note, `${p.name}: ${modelCount(result.models.length)} found.`);
  }
}

// What saving a provider or key found: its models, or why they could not be listed (the save stands).
function savedNote(note, saved) {
  note.classList.remove("error");
  say(note, saved.discoveryError ? `Saved. ${saved.discoveryError}` : `Saved ${saved.provider.name}: ${modelCount(saved.provider.pickable.length)}.`);
}

// Editing a key changes only its typed models: the service and the key are put away (and, disabled, are
// not required) until the form goes back to adding a key.
const setKeyFields = (shown) => {
  keyFields.hidden = !shown;
  keyService.disabled = keyField.disabled = !shown;
};
const keyEdit = editForm({
  drawer: keyDrawer,
  toggle: keyToggle,
  form: keyForm,
  title: keyFormTitle,
  cancel: keyCancel,
  error: keyError,
  focusAdd: () => keyService,
  fill(p) {
    setKeyFields(false);
    keyModels.value = p.manualModels.join("\n");
    keyModels.focus();
  },
  clear: () => setKeyFields(true),
});

// A new key sends typed models only when some are typed, so saving a key again keeps the ones it had.
keyForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  say(keyError, "");
  say(keyNote, "");
  const submit = keyForm.querySelector("button[type=submit]");
  submit.disabled = true;
  try {
    const editing = keyEdit.editing();
    const manualModels = typedModels(keyModels);
    const saved = editing === null
      ? await api("/api/models/keys", {
        method: "POST", body: { catalogId: keyService.value, key: keyField.value, ...(manualModels.length > 0 ? { manualModels } : {}) },
      })
      : await api(`/api/models/keys/${encodeURIComponent(editing.id)}`, { method: "PATCH", body: { manualModels } });
    keyEdit.stop();
    savedNote(keyNote, saved);
    await reload();
  } catch (err) {
    if (err.code !== SESSION_EXPIRED) say(keyError, err.message);
  } finally {
    submit.disabled = false;
  }
});

// ---- providers (admins) ----

function providerRow(p) {
  const li = el("li", "row");
  const text = el("div", "row-text");
  const title = el("div", "row-title");
  title.append(el("span", "", p.name));
  if (p.remote) title.append(remoteMark());
  text.append(
    title,
    el("span", "muted mono", `${p.baseUrl} · ${words(STYLE_LABELS, p.api)} · ${keyText(p)} · ${modelCount(p.pickable.length)}`),
  );
  const controls = el("div", "row-controls");
  const refresh = button("Refresh", "refresh");
  refresh.addEventListener("click", () => refreshModels(p, refresh, providerNote));
  const edit = button("Edit", "edit");
  edit.addEventListener("click", () => providerEdit.start(p, `Change ${p.name}`));
  const remove = button("Remove", "remove", "plain danger");
  remove.addEventListener("click", async () => {
    const done = await change([remove], providerNote, () => api(`/api/models/providers/${encodeURIComponent(p.id)}`, { method: "DELETE" }));
    if (done !== null && providerEdit.editing()?.id === p.id) providerEdit.stop();
  });
  controls.append(refresh, edit, remove);
  li.append(text, controls);
  return li;
}

const providerEdit = editForm({
  drawer: providerDrawer,
  toggle: providerToggle,
  form: providerForm,
  title: providerFormTitle,
  cancel: providerCancel,
  error: providerError,
  focusAdd: () => providerName,
  fill(p) {
    providerName.value = p.name;
    providerUrl.value = p.baseUrl;
    providerApi.value = p.api;
    providerKey.value = "";
    providerKey.placeholder = p.hasKey ? "Leave empty to keep the saved key" : "";
    forgetKey.checked = false;
    forgetRow.hidden = !p.hasKey;
    providerModels.value = p.manualModels.join("\n");
    providerName.focus();
  },
  clear() {
    providerKey.placeholder = "";
    forgetRow.hidden = true;
  },
});

// Sends the form as typed: the models one per line, a key only when one is typed (or "" to remove it).
providerForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  say(providerError, "");
  say(providerNote, "");
  const body = {
    name: providerName.value, baseUrl: providerUrl.value, api: providerApi.value,
    manualModels: typedModels(providerModels),
  };
  if (forgetKey.checked) body.key = "";
  else if (providerKey.value !== "") body.key = providerKey.value;
  const submit = providerForm.querySelector("button[type=submit]");
  submit.disabled = true;
  try {
    const editing = providerEdit.editing();
    const saved = editing === null
      ? await api("/api/models/providers", { method: "POST", body })
      : await api(`/api/models/providers/${encodeURIComponent(editing.id)}`, { method: "PATCH", body });
    providerEdit.stop();
    savedNote(providerNote, saved);
    await reload();
  } catch (err) {
    if (err.code !== SESSION_EXPIRED) say(providerError, err.message);
  } finally {
    submit.disabled = false;
  }
});

// ---- default roles for everyone (admins) ----

// `providers` are the ones the API says a default may name.
function defaultRow(d, providers) {
  const name = words(SLOT_LABELS, d.role);
  const li = el("li", "row role-row");
  li.dataset.role = d.role;
  const text = el("div", "row-text");
  const title = el("div", "row-title");
  title.append(el("span", "", name));
  if (d.provider?.remote) title.append(remoteMark());
  text.append(title);
  const controls = el("div", "row-controls choice-controls");
  const save = (choice, held) =>
    change(held, defaultsError, () => api(`/api/models/defaults/${encodeURIComponent(d.role)}`, { method: "PUT", body: choice }));
  controls.append(...choiceControls(name, providers, d.choice, save));
  li.append(text, controls);
  return li;
}

// ---- speech (tts) ----

function populateDatalist(datalist, providers, providerId) {
  const chosen = (providers ?? []).find((p) => p.id === providerId);
  datalist.replaceChildren(...(chosen?.pickable ?? []).map((m) => {
    const opt = document.createElement("option");
    opt.value = m;
    return opt;
  }));
}

function readVoiceInputs(prefix) {
  const out = {};
  for (const name of TTS_VOICE_NAMES) {
    const val = $(`${prefix}-${name}`).value.trim();
    if (val !== "") out[name] = val;
  }
  return out;
}

function fillVoiceInputs(prefix, voices, defaults) {
  for (const name of TTS_VOICE_NAMES) {
    const input = $(`${prefix}-${name}`);
    input.placeholder = defaults?.[name] ?? name;
    input.value = voices?.[name] ?? "";
  }
}

function renderTts() {
  const tts = view.tts;
  if (!tts) return;
  if (tts.resolved) {
    const where = tts.resolved.provider.remote ? "remote" : "local";
    const from = tts.resolved.from === "you" ? "your override" : "admin default";
    ttsResolved.textContent = `Active: ${tts.resolved.choice.model} via ${tts.resolved.provider.name} (${where}, ${from})`;
  } else {
    ttsResolved.textContent = "Not configured yet. Pick an OpenAI-compatible provider and speech model below.";
  }

  const personalProviders = tts.providers ?? [];
  options(ttsProvider, [["", personalProviders.length > 0 ? "Choose provider…" : "No OpenAI-compatible providers"], ...personalProviders.map((p) => [p.id, `${p.name}${p.remote ? " (remote)" : ""}`])]);
  ttsProvider.value = tts.own?.providerId ?? "";
  ttsModel.value = tts.own?.model ?? "";
  populateDatalist(ttsModelsList, personalProviders, ttsProvider.value);
  fillVoiceInputs("folio-tts-voice", tts.own?.voices, tts.defaultVoiceMap);
  ttsClear.disabled = tts.own === null;
  ttsTest.disabled = !tts.resolved;

  ttsDefaultWrap.hidden = !view.admin;
  if (view.admin) {
    const instProviders = tts.defaultProviders ?? [];
    options(ttsDefaultProvider, [["", instProviders.length > 0 ? "Choose instance provider…" : "No OpenAI-compatible instance providers"], ...instProviders.map((p) => [p.id, `${p.name}${p.remote ? " (remote)" : ""}`])]);
    ttsDefaultProvider.value = tts.adminDefault?.choice.providerId ?? "";
    ttsDefaultModel.value = tts.adminDefault?.choice.model ?? "";
    populateDatalist(ttsDefaultModelsList, instProviders, ttsDefaultProvider.value);
    fillVoiceInputs("folio-tts-default-voice", tts.adminDefault?.choice.voices, tts.defaultVoiceMap);
    ttsDefaultClear.disabled = tts.adminDefault === null;
  }
}

ttsProvider.addEventListener("change", () => populateDatalist(ttsModelsList, view?.tts?.providers, ttsProvider.value));
ttsDefaultProvider.addEventListener("change", () => populateDatalist(ttsDefaultModelsList, view?.tts?.defaultProviders, ttsDefaultProvider.value));

async function runMediaAction(buttons, statusEl, pendingText, work, doneText, restore) {
  statusEl.classList.remove("error");
  for (const b of buttons) b.disabled = true;
  say(statusEl, pendingText);
  try {
    const result = await work();
    if (doneText) say(statusEl, typeof doneText === "function" ? doneText(result) : doneText);
  } catch (err) {
    if (err.code === SESSION_EXPIRED) {
      say(statusEl, "");
      return;
    }
    statusEl.classList.add("error");
    say(statusEl, err.message);
  } finally {
    for (const b of buttons) b.disabled = false;
    restore();
  }
}

const syncTtsButtons = () => {
  ttsClear.disabled = !view?.tts?.own;
  ttsTest.disabled = !view?.tts?.resolved;
  ttsDefaultClear.disabled = !view?.tts?.adminDefault;
};

const ttsSubmitBtn = ttsForm.querySelector('button[type="submit"]');
const ttsDefaultSubmitBtn = ttsDefaultForm.querySelector('button[type="submit"]');

ttsForm.addEventListener("submit", (e) => {
  e.preventDefault();
  ttsStatus.classList.remove("error");
  if (!ttsProvider.value || !ttsModel.value.trim()) {
    ttsStatus.classList.add("error");
    say(ttsStatus, "Choose a provider and enter a speech model name.");
    return;
  }
  void runMediaAction(
    [ttsSubmitBtn, ttsClear, ttsTest],
    ttsStatus,
    "Saving…",
    async () => {
      await api("/api/models/tts", {
        method: "PUT",
        body: { providerId: ttsProvider.value, model: ttsModel.value.trim(), voices: readVoiceInputs("folio-tts-voice") },
      });
      await reload();
    },
    "Saved.",
    syncTtsButtons,
  );
});

ttsClear.addEventListener("click", () => {
  void runMediaAction(
    [ttsSubmitBtn, ttsClear, ttsTest],
    ttsStatus,
    "Clearing…",
    async () => {
      await api("/api/models/tts", { method: "DELETE" });
      await reload();
    },
    "Cleared personal speech override.",
    syncTtsButtons,
  );
});

ttsTest.addEventListener("click", () => {
  void runMediaAction(
    [ttsSubmitBtn, ttsClear, ttsTest],
    ttsStatus,
    "Testing speech endpoint…",
    () => api("/api/models/tts/test", { method: "POST" }),
    (res) => `OK — ${res.bytes} bytes (${res.contentType}, voice ${res.voice}).`,
    syncTtsButtons,
  );
});

ttsDefaultForm.addEventListener("submit", (e) => {
  e.preventDefault();
  ttsDefaultStatus.classList.remove("error");
  if (!ttsDefaultProvider.value || !ttsDefaultModel.value.trim()) {
    ttsDefaultStatus.classList.add("error");
    say(ttsDefaultStatus, "Choose an instance provider and enter a speech model name.");
    return;
  }
  void runMediaAction(
    [ttsDefaultSubmitBtn, ttsDefaultClear],
    ttsDefaultStatus,
    "Saving…",
    async () => {
      await api("/api/models/tts/default", {
        method: "PUT",
        body: { providerId: ttsDefaultProvider.value, model: ttsDefaultModel.value.trim(), voices: readVoiceInputs("folio-tts-default-voice") },
      });
      await reload();
    },
    "Saved default.",
    syncTtsButtons,
  );
});

ttsDefaultClear.addEventListener("click", () => {
  void runMediaAction(
    [ttsDefaultSubmitBtn, ttsDefaultClear],
    ttsDefaultStatus,
    "Clearing…",
    async () => {
      await api("/api/models/tts/default", { method: "DELETE" });
      await reload();
    },
    "Cleared default.",
    syncTtsButtons,
  );
});

// ---- dictation (speech-to-text) ----

function renderDictation() {
  const dictation = view.dictation;
  if (!dictation) return;
  if (dictation.resolved) {
    const where = dictation.resolved.provider.remote ? "remote" : "local";
    const from = dictation.resolved.from === "you" ? "your override" : "admin default";
    const lang = dictation.resolved.choice.language ? ` · language ${dictation.resolved.choice.language}` : "";
    dictationResolved.textContent = `Active: ${dictation.resolved.choice.model} via ${dictation.resolved.provider.name} (${where}, ${from})${lang}`;
  } else {
    dictationResolved.textContent = "Not configured yet. Pick an OpenAI-compatible provider and transcription model below.";
  }

  const personalProviders = dictation.providers ?? [];
  options(dictationProvider, [["", personalProviders.length > 0 ? "Choose provider…" : "No OpenAI-compatible providers"], ...personalProviders.map((p) => [p.id, `${p.name}${p.remote ? " (remote)" : ""}`])]);
  dictationProvider.value = dictation.own?.providerId ?? "";
  dictationModel.value = dictation.own?.model ?? "";
  dictationLanguage.value = dictation.own?.language ?? "";
  populateDatalist(dictationModelsList, personalProviders, dictationProvider.value);
  dictationClear.disabled = dictation.own === null;
  dictationTest.disabled = !dictation.resolved;

  dictationDefaultWrap.hidden = !view.admin;
  if (view.admin) {
    const instProviders = dictation.defaultProviders ?? [];
    options(dictationDefaultProvider, [["", instProviders.length > 0 ? "Choose instance provider…" : "No OpenAI-compatible instance providers"], ...instProviders.map((p) => [p.id, `${p.name}${p.remote ? " (remote)" : ""}`])]);
    dictationDefaultProvider.value = dictation.adminDefault?.choice.providerId ?? "";
    dictationDefaultModel.value = dictation.adminDefault?.choice.model ?? "";
    dictationDefaultLanguage.value = dictation.adminDefault?.choice.language ?? "";
    populateDatalist(dictationDefaultModelsList, instProviders, dictationDefaultProvider.value);
    dictationDefaultClear.disabled = dictation.adminDefault === null;
  }
}

dictationProvider.addEventListener("change", () => populateDatalist(dictationModelsList, view?.dictation?.providers, dictationProvider.value));
dictationDefaultProvider.addEventListener("change", () => populateDatalist(dictationDefaultModelsList, view?.dictation?.defaultProviders, dictationDefaultProvider.value));

const syncDictationButtons = () => {
  dictationClear.disabled = !view?.dictation?.own;
  dictationTest.disabled = !view?.dictation?.resolved;
  dictationDefaultClear.disabled = !view?.dictation?.adminDefault;
};

const dictationSubmitBtn = dictationForm.querySelector('button[type="submit"]');
const dictationDefaultSubmitBtn = dictationDefaultForm.querySelector('button[type="submit"]');

dictationForm.addEventListener("submit", (e) => {
  e.preventDefault();
  dictationStatus.classList.remove("error");
  if (!dictationProvider.value || !dictationModel.value.trim()) {
    dictationStatus.classList.add("error");
    say(dictationStatus, "Choose a provider and enter a transcription model name.");
    return;
  }
  void runMediaAction(
    [dictationSubmitBtn, dictationClear, dictationTest],
    dictationStatus,
    "Saving…",
    async () => {
      await api("/api/models/dictation", {
        method: "PUT",
        body: {
          providerId: dictationProvider.value,
          model: dictationModel.value.trim(),
          language: dictationLanguage.value.trim(),
        },
      });
      await reload();
    },
    "Saved.",
    syncDictationButtons,
  );
});

dictationClear.addEventListener("click", () => {
  void runMediaAction(
    [dictationSubmitBtn, dictationClear, dictationTest],
    dictationStatus,
    "Clearing…",
    async () => {
      await api("/api/models/dictation", { method: "DELETE" });
      await reload();
    },
    "Cleared personal dictation override.",
    syncDictationButtons,
  );
});

dictationTest.addEventListener("click", () => {
  void runMediaAction(
    [dictationSubmitBtn, dictationClear, dictationTest],
    dictationStatus,
    "Testing transcription endpoint…",
    () => api("/api/models/dictation/test", { method: "POST" }),
    (res) => `OK — ${res.model} responded in ${res.durationMs} ms.`,
    syncDictationButtons,
  );
});

dictationDefaultForm.addEventListener("submit", (e) => {
  e.preventDefault();
  dictationDefaultStatus.classList.remove("error");
  if (!dictationDefaultProvider.value || !dictationDefaultModel.value.trim()) {
    dictationDefaultStatus.classList.add("error");
    say(dictationDefaultStatus, "Choose an instance provider and enter a transcription model name.");
    return;
  }
  void runMediaAction(
    [dictationDefaultSubmitBtn, dictationDefaultClear],
    dictationDefaultStatus,
    "Saving…",
    async () => {
      await api("/api/models/dictation/default", {
        method: "PUT",
        body: {
          providerId: dictationDefaultProvider.value,
          model: dictationDefaultModel.value.trim(),
          language: dictationDefaultLanguage.value.trim(),
        },
      });
      await reload();
    },
    "Saved default.",
    syncDictationButtons,
  );
});

dictationDefaultClear.addEventListener("click", () => {
  void runMediaAction(
    [dictationDefaultSubmitBtn, dictationDefaultClear],
    dictationDefaultStatus,
    "Clearing…",
    async () => {
      await api("/api/models/dictation/default", { method: "DELETE" });
      await reload();
    },
    "Cleared default.",
    syncDictationButtons,
  );
});

// ---- the page ----

function options(select, entries) {
  select.replaceChildren(...entries.map(([value, label]) => {
    const option = el("option", "", label);
    option.value = value;
    return option;
  }));
}

function render() {
  closePopover(false);
  const noProviders = view.providers.length === 0;
  emptyCallout.hidden = !noProviders;
  if (noProviders) {
    if (view.admin) {
      emptyText.textContent = "No model providers connected yet. Add a local server (Ollama, llama.cpp, vLLM, or a local proxy) or save a personal cloud key.";
      emptyAction.textContent = "+ Add a provider";
      emptyAction.onclick = () => providerEdit.openAdd();
    } else {
      emptyText.textContent = "No model providers are configured on this instance yet. Add a personal cloud key below to choose models.";
      emptyAction.textContent = "+ Add a key";
      emptyAction.onclick = () => keyEdit.openAdd();
    }
  }
  roleList.replaceChildren(...view.roles.map(roleRow));
  renderTts();
  renderDictation();
  // Your own keys and the instance's providers are told apart by the provider's owner.
  const own = view.providers.filter((p) => p.owner !== null);
  const instance = view.providers.filter((p) => p.owner === null);
  keyList.replaceChildren(...(own.length > 0 ? own.map(keyRow) : [el("li", "row muted", "No keys yet.")]));
  providersSection.hidden = !view.admin;
  defaultsSection.hidden = !view.admin;
  if (!view.admin) return;
  providerList.replaceChildren(...(instance.length > 0 ? instance.map(providerRow) : [el("li", "row muted", "No providers yet.")]));
  defaultList.replaceChildren(...view.defaults.map((d) => defaultRow(d, view.defaultProviders)));
}

async function reload() {
  view = await api("/api/models");
  render();
}

whenSignedOut(() => {
  status.classList.add("error");
  status.replaceChildren("Your sign-in expired. ", signInAgainLink());
  status.hidden = false;
});

mountNav({
  onSignOutError: (err) => {
    status.classList.add("error");
    status.textContent = `Could not sign out: ${err.message}`;
    status.hidden = false;
  },
});

async function start() {
  try {
    view = await api("/api/models");
    options(keyService, view.catalog.map((c) => [c.id, c.name]));
    options(providerApi, view.apiStyles.map((s) => [s, words(STYLE_LABELS, s)]));
    providerNameHint.textContent = view.providerNameRule;
    render();
    status.hidden = true;
  } catch (err) {
    if (err.code === SESSION_EXPIRED) return;
    status.classList.add("error");
    status.textContent = `Could not load your models: ${err.message}`;
    status.hidden = false;
  }
}

start();
