// Shared top navigation bar behavior for authenticated pages (gallery, models, account, people):
// admin People link, builtin Sign out button, and optional /api/account callbacks.
import { SESSION_EXPIRED, api } from "./api.js";

// Mounts the shared top bar: account-driven links (People, Sign out), and optional
// callbacks for /api/account data, account load errors, and sign-out errors.
export function mountNav({ onAccount = null, onAccountError = null, onSignOutError = null } = {}) {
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
