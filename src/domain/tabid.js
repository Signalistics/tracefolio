// Domain rule: the id of a browser tab, as the viewer shell makes it and the server reads it: 16 random bytes
// as 22 base64url characters. Plain JavaScript because the shell is served as it is: src/http/ui.ts serves
// this very file at /ui/tabid.js for the shell to import, and src/domain/storage.ts and the page runtime
// import it from here, so the format has one home.
export const isTabId = (x) => typeof x === "string" && /^[A-Za-z0-9_-]{22}$/.test(x);

export function newTabId() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
