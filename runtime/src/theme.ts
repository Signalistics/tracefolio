// Base artifact theme (Obsidian Studio): automatically attaches /_theme/obsidian.css to unstyled
// HTML artifacts (and pages that explicitly opt in via <meta name="folio-theme" content="obsidian">),
// while leaving custom-styled apps/games and <meta name="folio-theme" content="none"> untouched.
// Syncs light/dark mode from the viewer shell (?theme= query param and live "theme" bridge pushes).
import { onPush } from "./bridge";

const THEME_HREF = "/_theme/obsidian.css";
const SKELETON_RESET = "*{box-sizing:border-box}body{margin:0}";

function applyThemeAttr(theme: unknown): void {
  const normalized = theme === "light" ? "light" : "dark";
  document.documentElement.dataset.folioTheme = normalized;
}

function hasAuthorStyles(): boolean {
  if (document.querySelector('link[rel~="stylesheet"]')) return true;
  if (document.querySelector("canvas")) return true;
  for (const style of document.querySelectorAll("style")) {
    const css = style.textContent?.trim() ?? "";
    if (css !== "" && css !== SKELETON_RESET) return true;
  }
  return false;
}

function maybeAttachTheme(): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="folio-theme"]')?.content.trim().toLowerCase();
  if (meta === "none") return;
  const alreadyLinked = [...document.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"]')].some(
    (link) => link.getAttribute("href") === THEME_HREF,
  );
  if (alreadyLinked) return;
  if (meta !== "obsidian" && hasAuthorStyles()) return;

  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = THEME_HREF;
  link.dataset.folioBase = "obsidian";
  (document.head ?? document.documentElement).prepend(link);
}

export function installTheme(): void {
  if (typeof document === "undefined" || !document.documentElement) return;
  const search = typeof window !== "undefined" && window.location ? window.location.search : "";
  const initial = new URLSearchParams(search).get("theme");
  applyThemeAttr(initial);

  if (typeof window !== "undefined" && window.parent !== window) {
    onPush("theme", (data) => {
      const next = (data as { theme?: unknown } | null)?.theme;
      if (next === "light" || next === "dark") applyThemeAttr(next);
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", maybeAttachTheme, { once: true });
  } else {
    maybeAttachTheme();
  }
}
