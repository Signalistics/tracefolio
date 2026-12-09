// Shared top navigation bar behavior for authenticated pages (gallery, models, account, people):
// theme switcher (light/dark, stored in localStorage), admin People link, builtin Sign out button,
// and an optional callback for /api/account data (e.g. gallery's update notice).
import { SESSION_EXPIRED, api } from "./api.js";

const SVG_NS = "http://www.w3.org/2000/svg";

function icon(paths) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "ic");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

const SUN = ["M12 2v2", "M12 20v2", "M4.93 4.93l1.41 1.41", "M17.66 17.66l1.41 1.41", "M2 12h2", "M20 12h2", "M6.34 17.66l-1.41 1.41", "M19.07 4.93l-1.41 1.41", "M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10z"];
const MOON = ["M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"];

export function mountThemeToggle(button = document.getElementById("folio-theme-toggle")) {
  if (!button) return;
  const draw = () => {
    const dark = document.documentElement.dataset.theme !== "light";
    button.replaceChildren(icon(dark ? SUN : MOON));
    button.title = dark ? "Switch to light theme" : "Switch to dark theme";
    button.setAttribute("aria-label", button.title);
  };
  draw();
  button.addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem("folio-theme", next);
    } catch {
      // storage blocked; theme still applies for this load
    }
    draw();
  });
}

// Mounts the shared top bar: theme toggle, account-driven links (People, Sign out), and optional
// callbacks for /api/account data, account load errors, and sign-out errors.
export function mountNav({ onAccount = null, onAccountError = null, onSignOutError = null } = {}) {
  mountThemeToggle();
  const peopleLink = document.getElementById("folio-nav-people");
  const signout = document.getElementById("folio-signout");

  if (signout) {
    signout.addEventListener("click", async () => {
      signout.disabled = true;
      try {
        await api("/api/signout", { method: "POST" });
        location.assign("/signin");
      } catch (err) {
        signout.disabled = false;
        if (err.code !== SESSION_EXPIRED) onSignOutError?.(err);
      }
    });
  }

  api("/api/account").then((me) => {
    if (peopleLink) peopleLink.hidden = !me.canManagePeople;
    if (signout) signout.hidden = me.mode !== "builtin";
    onAccount?.(me);
  }, (err) => {
    if (err.code === SESSION_EXPIRED) return;
    if (onAccountError) onAccountError(err);
    else console.error("could not load the account for the header:", err);
  });
}
