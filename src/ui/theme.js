// Owns the light/dark theme across every TraceFolio page:
// 1. Applies data-theme synchronously in <head> before first paint (defaults to dark).
// 2. Wires any [data-theme-choice="dark"|"light"] buttons on Settings > Theme and keeps their
//    aria-pressed state synced on click, Back/Forward cache restore (pageshow), and other tabs (storage).
(() => {
  const KEY = "folio-theme";

  const readSaved = () => {
    try {
      return localStorage.getItem(KEY) === "light" ? "light" : "dark";
    } catch {
      return "dark";
    }
  };

  const syncChoices = (theme) => {
    for (const btn of document.querySelectorAll("[data-theme-choice]")) {
      const active = btn.dataset.themeChoice === theme;
      btn.setAttribute("aria-pressed", String(active));
      const state = btn.querySelector(".theme-card-state");
      if (state) state.textContent = active ? "Active" : "";
    }
  };

  const apply = (theme) => {
    document.documentElement.dataset.theme = theme;
    syncChoices(theme);
  };

  const set = (theme) => {
    const next = theme === "light" ? "light" : "dark";
    try {
      localStorage.setItem(KEY, next);
    } catch {
      // storage blocked; theme still applies for this load
    }
    apply(next);
  };

  const mountChoices = () => {
    syncChoices(readSaved());
    for (const btn of document.querySelectorAll("[data-theme-choice]")) {
      if (btn.dataset.themeWired === "1") continue;
      btn.dataset.themeWired = "1";
      btn.addEventListener("click", () => set(btn.dataset.themeChoice));
    }
  };

  apply(readSaved());

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountChoices, { once: true });
  } else {
    mountChoices();
  }

  window.addEventListener("pageshow", () => apply(readSaved()));
  window.addEventListener("storage", (event) => {
    if (event.key === KEY) apply(readSaved());
  });
})();
