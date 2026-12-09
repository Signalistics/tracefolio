// Owns the light/dark theme across every TraceFolio page:
// 1. Applies data-theme synchronously in <head> before first paint (defaults to dark).
// 2. Wires #folio-theme-toggle as soon as the DOM parses (no wait for ES module imports),
//    using static SVG icons toggled via CSS so clicking never replaces DOM nodes.
// 3. Keeps theme synced across tabs (storage) and Back/Forward cache restores (pageshow).
(() => {
  const KEY = "folio-theme";
  const SVG_NS = "http://www.w3.org/2000/svg";
  const SUN = ["M12 2v2", "M12 20v2", "M4.93 4.93l1.41 1.41", "M17.66 17.66l1.41 1.41", "M2 12h2", "M20 12h2", "M6.34 17.66l-1.41 1.41", "M19.07 4.93l-1.41 1.41", "M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10z"];
  const MOON = ["M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"];

  const readSaved = () => {
    try {
      return localStorage.getItem(KEY) === "light" ? "light" : "dark";
    } catch {
      return "dark";
    }
  };

  const apply = (theme) => {
    document.documentElement.dataset.theme = theme;
    const button = document.getElementById("folio-theme-toggle");
    if (button) {
      const label = theme === "light" ? "Switch to dark theme" : "Switch to light theme";
      button.title = label;
      button.setAttribute("aria-label", label);
    }
  };

  const makeIcon = (className, paths) => {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", `ic ${className}`);
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    for (const d of paths) {
      const p = document.createElementNS(SVG_NS, "path");
      p.setAttribute("d", d);
      svg.append(p);
    }
    return svg;
  };

  const mountButton = () => {
    const button = document.getElementById("folio-theme-toggle");
    if (!button || button.dataset.themeWired === "1") return;
    button.dataset.themeWired = "1";
    button.replaceChildren(makeIcon("theme-icon-sun", SUN), makeIcon("theme-icon-moon", MOON));
    apply(readSaved());
    button.addEventListener("click", () => {
      const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
      try {
        localStorage.setItem(KEY, next);
      } catch {
        // storage blocked; theme still applies for this load
      }
      apply(next);
    });
  };

  // Apply immediately in <head> before first paint.
  apply(readSaved());

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountButton, { once: true });
  } else {
    mountButton();
  }

  window.addEventListener("pageshow", () => apply(readSaved()));
  window.addEventListener("storage", (event) => {
    if (event.key === KEY) apply(readSaved());
  });
})();
