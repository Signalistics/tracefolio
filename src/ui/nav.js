// Shared top navigation bar & Settings gear menu behavior across authenticated pages
// (gallery, account, models, people): gear dropdown open/close, admin-gated Models and People
// entries (both in the gear menu and in the Settings subnav), builtin Sign out, and /api/account hooks.
import { SESSION_EXPIRED, api } from "./api.js";

function wireSettingsMenu() {
  const menu = document.getElementById("folio-settings-menu");
  if (!menu) return;
  menu.addEventListener("click", (event) => {
    if (event.target.closest("a")) menu.open = false;
  });
  document.addEventListener("click", (event) => {
    if (menu.open && !menu.contains(event.target)) menu.open = false;
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && menu.open) {
      menu.open = false;
      menu.querySelector("summary")?.focus();
    }
  });
}

// Mounts the shared top bar: gear menu interactions, account-driven visibility for Models (admin),
// People (admin + builtin), and Sign out (builtin), plus optional callbacks.
export function mountNav({ onAccount = null, onAccountError = null, onSignOutError = null } = {}) {
  wireSettingsMenu();

  const adminSep = document.getElementById("folio-nav-admin-sep");
  const systemLink = document.getElementById("folio-nav-system");
  const modelsLink = document.getElementById("folio-nav-models");
  const webhooksLink = document.getElementById("folio-nav-webhooks");
  const peopleLink = document.getElementById("folio-nav-people");
  const signout = document.getElementById("folio-signout");
  const signoutSep = document.getElementById("folio-nav-signout-sep");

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
    const showAdmin = me.isAdmin || me.canManagePeople;
    if (adminSep) adminSep.hidden = !showAdmin;
    if (systemLink) systemLink.hidden = !me.isAdmin;
    if (modelsLink) modelsLink.hidden = !me.isAdmin;
    if (webhooksLink) webhooksLink.hidden = !me.isAdmin;
    if (peopleLink) peopleLink.hidden = !me.canManagePeople;
    const builtin = me.mode === "builtin";
    if (signout) signout.hidden = !builtin;
    if (signoutSep) signoutSep.hidden = !builtin;
    for (const el of document.querySelectorAll("[data-settings-admin]")) el.hidden = !me.isAdmin;
    for (const el of document.querySelectorAll("[data-settings-people]")) el.hidden = !me.canManagePeople;
    onAccount?.(me);
  }, (err) => {
    if (err.code === SESSION_EXPIRED) return;
    if (onAccountError) onAccountError(err);
    else console.error("could not load the account for the header:", err);
  });
}
