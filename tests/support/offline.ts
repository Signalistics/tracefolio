// Test preload (bunfig.toml): tests never touch the real network. A fetch over http(s) to anything but
// this machine fails at once, as it would offline. Every test server checks for updates at start, and
// with the default FOLIO_UPDATE_URL that check would otherwise ask GitHub; this way it is recorded as a
// failed check and the test goes on. A server run as its own process does not get this preload: give
// it a FOLIO_UPDATE_URL on this machine (startupOutput in servers.ts does).
const realFetch = globalThis.fetch;
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;

function urlOf(input: string | URL | Request): URL | null {
  const text = input instanceof Request ? input.url : String(input);
  return URL.canParse(text) ? new URL(text) : null;
}

globalThis.fetch = Object.assign((input: string | URL | Request, init?: RequestInit) => {
  const url = urlOf(input);
  if (url !== null && (url.protocol === "http:" || url.protocol === "https:") && !LOOPBACK.test(url.hostname)) {
    return Promise.reject(new TypeError(`tests stay offline: no fetch to ${url.host}`));
  }
  return realFetch(input, init);
}, realFetch);
