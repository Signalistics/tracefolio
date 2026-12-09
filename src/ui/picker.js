// The searchable model combobox: one compact button that opens a floating searchable popover grouped
// by provider, with "remote" tagged on providers outside the local network. Used by the viewer bar
// (mountPicker, setting the person's current model) and every role row on the Models page
// (createModelCombobox). Display only: providers, pickable models, resolution and remote flags are
// /api/models's answer.
import { SESSION_EXPIRED, api } from "./api.js";
import { el } from "./dom.js";

const SVG_NS = "http://www.w3.org/2000/svg";

function chevronIcon() {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "ic ic-sm combo-caret");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "m6 9 6 6 6-6");
  svg.append(path);
  return svg;
}

// What the person's `current` role comes to in /api/models's `roles`: {choice, from, provider}, or null
// when it comes to no model.
export const currentResolved = (roles) => roles.find((r) => r.slot === "current").resolved ?? null;

// One shared floating popover per document, anchored to whichever combobox trigger is open.
let shared = null;
let openInstance = null;

function ensurePopover() {
  if (shared !== null) return shared;
  const root = el("div", "combo-popover");
  root.id = "folio-model-popover";
  root.setAttribute("role", "dialog");
  root.hidden = true;

  const searchWrap = el("div", "combo-search-wrap");
  const search = el("input", "field model-search");
  search.type = "search";
  search.placeholder = "Search models";
  search.autocomplete = "off";
  searchWrap.append(search);

  const list = el("div", "combo-list");
  list.setAttribute("role", "listbox");

  root.append(searchWrap, list);
  document.body.append(root);

  search.addEventListener("input", () => openInstance?.renderList(search.value));
  root.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      closePopover(true);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const items = [...list.querySelectorAll("button.combo-option")];
      if (items.length === 0) return;
      event.preventDefault();
      const idx = items.indexOf(document.activeElement);
      if (event.key === "ArrowDown") {
        items[idx < 0 ? 0 : Math.min(idx + 1, items.length - 1)].focus();
      } else if (idx <= 0) {
        search.focus();
      } else {
        items[idx - 1].focus();
      }
    }
  });
  document.addEventListener("click", (event) => {
    if (openInstance === null) return;
    if (root.contains(event.target) || openInstance.trigger.contains(event.target)) return;
    closePopover(false);
  });
  window.addEventListener("resize", () => {
    if (openInstance !== null) positionPopover(openInstance.trigger);
  });

  shared = { root, search, list };
  return shared;
}

function positionPopover(trigger) {
  const { root } = ensurePopover();
  const rect = trigger.getBoundingClientRect();
  const margin = 8;
  const popWidth = Math.min(320, window.innerWidth - margin * 2);
  const left = Math.max(margin, Math.min(rect.left, window.innerWidth - popWidth - margin));
  root.style.left = `${left}px`;
  root.style.width = `${popWidth}px`;
  const spaceBelow = window.innerHeight - rect.bottom - margin;
  const spaceAbove = rect.top - margin;
  if (spaceBelow < 220 && spaceAbove > spaceBelow) {
    root.style.top = "auto";
    root.style.bottom = `${window.innerHeight - rect.top + 4}px`;
  } else {
    root.style.bottom = "auto";
    root.style.top = `${rect.bottom + 4}px`;
  }
}

export function closePopover(returnFocus = false) {
  if (openInstance === null || shared === null) return;
  const trigger = openInstance.trigger;
  trigger.setAttribute("aria-expanded", "false");
  shared.root.hidden = true;
  openInstance = null;
  if (returnFocus) trigger.focus();
}

// A compact searchable model combobox. `providers` is /api/models's provider list, `chosen` is
// {providerId, model} or null, `empty` is the label for choosing nothing (e.g. "Not set" on Models,
// null in the viewer bar where clearing is not offered). `onSelect(choice)` fires with {providerId, model}
// or null when the viewer picks an option.
export function createModelCombobox({ providers, chosen, empty = null, label, onSelect }) {
  let currentProviders = providers;
  let currentChosen = chosen;

  const trigger = el("button", "combo-trigger model-select");
  trigger.type = "button";
  trigger.setAttribute("aria-label", label);
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-expanded", "false");

  const labelSpan = el("span", "combo-label");
  const remoteBadge = el("span", "badge", "remote");
  remoteBadge.hidden = true;
  const caret = chevronIcon();
  trigger.append(labelSpan, remoteBadge, caret);

  const isChosen = (p, model) =>
    currentChosen !== null && currentChosen.providerId === p.id && currentChosen.model === model;

  const chosenProvider = () =>
    currentChosen === null ? null : currentProviders.find((p) => p.id === currentChosen.providerId) ?? null;

  function drawTrigger() {
    const provider = chosenProvider();
    if (currentChosen !== null) {
      labelSpan.textContent = currentChosen.model;
      trigger.title = provider ? `${provider.name} · ${currentChosen.model}` : currentChosen.model;
      trigger.classList.remove("is-empty");
      remoteBadge.hidden = !(provider?.remote);
    } else {
      labelSpan.textContent = empty ?? "Choose a model";
      trigger.title = label;
      trigger.classList.add("is-empty");
      remoteBadge.hidden = true;
    }
  }

  function hasModels() {
    return currentProviders.some((p) => p.pickable.length > 0 || (currentChosen?.providerId === p.id));
  }

  function renderList(filter = "") {
    const { list } = ensurePopover();
    const wanted = filter.trim().toLowerCase();
    const nodes = [];

    if (empty !== null) {
      const clearBtn = el("button", "combo-option combo-clear");
      clearBtn.type = "button";
      clearBtn.setAttribute("role", "option");
      clearBtn.setAttribute("aria-selected", String(currentChosen === null));
      clearBtn.dataset.value = "";
      clearBtn.append(el("span", "combo-option-name", empty));
      clearBtn.addEventListener("click", () => {
        closePopover(true);
        onSelect(null);
      });
      nodes.push(clearBtn);
    }

    let count = 0;
    for (const p of currentProviders) {
      const models = currentChosen?.providerId === p.id && !p.pickable.includes(currentChosen.model)
        ? [...p.pickable, currentChosen.model]
        : p.pickable;
      const matched = models.filter(
        (model) => wanted === "" || `${p.name} ${model}`.toLowerCase().includes(wanted) || isChosen(p, model),
      );
      if (matched.length === 0) continue;

      const group = el("div", "combo-group");
      group.dataset.provider = p.name;
      group.append(el("div", "combo-group-label", p.name));
      for (const model of matched) {
        const opt = el("button", "combo-option");
        opt.type = "button";
        opt.setAttribute("role", "option");
        opt.setAttribute("aria-selected", String(isChosen(p, model)));
        opt.dataset.provider = p.name;
        opt.dataset.model = model;
        opt.append(el("span", "combo-option-name", model));
        if (p.remote) opt.append(el("span", "badge", "remote"));
        opt.addEventListener("click", () => {
          closePopover(true);
          onSelect({ providerId: p.id, model });
        });
        group.append(opt);
        count++;
      }
      nodes.push(group);
    }

    if (count === 0) {
      nodes.push(el("p", "combo-empty", wanted === "" ? "No models available — add a provider or key first." : "No matching models"));
    }
    list.replaceChildren(...nodes);
  }

  const instance = { trigger, renderList };

  trigger.addEventListener("click", (event) => {
    event.stopPropagation();
    if (trigger.disabled) return;
    if (openInstance === instance) {
      closePopover(false);
      return;
    }
    if (openInstance !== null) closePopover(false);
    const { root, search } = ensurePopover();
    openInstance = instance;
    search.value = "";
    search.setAttribute("aria-label", `Search ${label}`);
    renderList("");
    root.hidden = false;
    positionPopover(trigger);
    trigger.setAttribute("aria-expanded", "true");
    search.focus();
  });

  drawTrigger();

  return {
    trigger,
    hasModels,
    setState(nextProviders, nextChosen) {
      currentProviders = nextProviders;
      currentChosen = nextChosen;
      drawTrigger();
      if (openInstance === instance && shared !== null) renderList(shared.search.value);
    },
    setDisabled(on) {
      trigger.disabled = on;
      if (on && openInstance === instance) closePopover(false);
    },
  };
}

// The viewer bar's model picker: shown only when there is a model to pick. Choosing one saves the
// provider and model as the person's current model (with no thinking level; levels live on /models).
// A refusal puts the saved one back and says why.
export async function mountPicker(host) {
  if (!host) return;
  let view;
  try {
    view = await api("/api/models");
  } catch (err) {
    if (err.code !== SESSION_EXPIRED) console.error("could not load the models for the picker:", err);
    return;
  }
  const currentOf = (roles) => currentResolved(roles)?.choice ?? null;
  let shown = currentOf(view.roles);

  const error = el("span", "error picker-error");
  error.setAttribute("role", "alert");
  error.hidden = true;

  const combo = createModelCombobox({
    providers: view.providers,
    chosen: shown,
    empty: null,
    label: "Current model",
    async onSelect(picked) {
      if (picked === null) return;
      combo.setDisabled(true);
      error.hidden = true;
      try {
        const { roles } = await api("/api/models/roles/current", { method: "PUT", body: picked });
        shown = currentOf(roles);
        window.dispatchEvent(new CustomEvent("folio:model-changed", { detail: { roles } }));
      } catch (err) {
        if (err.code !== SESSION_EXPIRED) {
          error.textContent = err.message;
          error.hidden = false;
        }
      } finally {
        combo.setState(view.providers, shown);
        combo.setDisabled(false);
      }
    },
  });

  if (!combo.hasModels()) return;
  host.replaceChildren(combo.trigger, error);
  host.hidden = false;
}
