// The model select: every model a person can pick, one group per provider, "remote" in the label of a
// model whose provider is outside the local network, and the search box that narrows it. The Models page
// fills each role's select with fillModelSelect; mountPicker puts a compact one, with its search box, in
// the gallery header and the viewer bar that sets the person's current model. Display only: the
// providers, the models each offers, what a role comes to and whether a provider is remote are
// /api/models's answer.
import { SESSION_EXPIRED, api } from "./api.js";
import { el } from "./dom.js";

// The choice of provider and model an option stands for, or null for the option that chooses nothing.
export const choiceOf = (select) => (select.value === "" ? null : JSON.parse(select.value));

// Fills `select` with each provider's pickable models and selects `chosen` ({providerId, model} or null).
// A chosen model its provider no longer lists is still shown, since it is what is saved. `filter` keeps
// only the models whose provider or name holds it (the chosen one always stays). `empty` labels a first
// option that chooses nothing; without it, that option is there only while nothing is chosen.
export function fillModelSelect(select, providers, chosen, { empty = null, filter = "" } = {}) {
  const wanted = filter.trim().toLowerCase();
  const isChosen = (p, model) => chosen !== null && chosen.providerId === p.id && chosen.model === model;
  const groups = [];
  for (const p of providers) {
    const models = chosen?.providerId === p.id && !p.pickable.includes(chosen.model) ? [...p.pickable, chosen.model] : p.pickable;
    const group = el("optgroup");
    group.label = p.name;
    for (const model of models) {
      if (wanted !== "" && !`${p.name} ${model}`.toLowerCase().includes(wanted) && !isChosen(p, model)) continue;
      const option = el("option", "", p.remote ? `${model} · remote` : model);
      option.value = JSON.stringify({ providerId: p.id, model });
      option.selected = isChosen(p, model);
      group.append(option);
    }
    if (group.childElementCount > 0) groups.push(group);
  }
  const nothing = empty ?? (chosen === null ? "Choose a model" : null);
  if (nothing !== null) {
    const option = el("option", "", nothing);
    option.value = "";
    option.selected = chosen === null;
    groups.unshift(option);
  }
  select.replaceChildren(...groups);
}

// What the person's `current` role comes to in /api/models's `roles`: {choice, from, provider}, or null
// when it comes to no model.
export const currentResolved = (roles) => roles.find((r) => r.slot === "current").resolved ?? null;

// The search box that narrows a model select: `narrow` gets what is typed, at each keystroke.
export function modelSearch(label, narrow) {
  const search = el("input", "field model-search");
  search.type = "search";
  search.placeholder = "Search models";
  search.autocomplete = "off";
  search.setAttribute("aria-label", label);
  search.addEventListener("input", () => narrow(search.value));
  return search;
}

// The picker: shown only when there is a model to pick. Choosing one saves the provider and model as the
// person's current model; the level is set on the Models page, never here. A refusal puts the saved one
// back and says why.
export async function mountPicker(host) {
  let view;
  try {
    view = await api("/api/models");
  } catch (err) {
    if (err.code !== SESSION_EXPIRED) console.error("could not load the models for the picker:", err);
    return;
  }
  const currentOf = (roles) => currentResolved(roles)?.choice ?? null;
  let shown = currentOf(view.roles);
  const select = el("select", "field picker-select");
  select.setAttribute("aria-label", "Current model");
  const error = el("span", "error picker-error");
  error.setAttribute("role", "alert");
  error.hidden = true;
  let filter = "";
  const fill = () => fillModelSelect(select, view.providers, shown, { filter });
  fill();
  if (select.querySelector("optgroup") === null) return;
  const search = modelSearch("Search models", (text) => {
    filter = text;
    fill();
  });

  select.addEventListener("change", async () => {
    const picked = choiceOf(select);
    if (picked === null) return;
    select.disabled = true;
    error.hidden = true;
    try {
      const { roles } = await api("/api/models/roles/current", { method: "PUT", body: picked });
      shown = currentOf(roles);
    } catch (err) {
      if (err.code !== SESSION_EXPIRED) {
        error.textContent = err.message;
        error.hidden = false;
      }
    } finally {
      fill();
      select.disabled = false;
    }
  });
  host.replaceChildren(search, select, error);
  host.hidden = false;
}
