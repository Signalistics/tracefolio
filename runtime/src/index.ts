// Folio page runtime 0.2.99, bundled by `buildRuntime` (src/http/content.ts) into the one script the
// content port serves at /_runtime/0.2.99.js. Each concern below runs as the page loads, before its own
// scripts. `window.claude.use()` and its bridge to the viewer shell come from ./use.
import { onPush } from "./bridge";
import { installComments } from "./comments";
import { installStorage } from "./storage";
import { installTheme } from "./theme";
import "./use";

installStorage(); // before anything of the page runs: its scripts expect a working localStorage
installTheme();
// Comment mode's listeners go first of all, so while it is on the page's own never hear a pick.
installComments();
if (window.parent !== window) {
  onPush("asset", (data) => {
    window.dispatchEvent(new CustomEvent("folio:asset-updated", { detail: data }));
  });
}

// A page has no business opening peer connections (their STUN/ICE traffic is UDP, which the page's
// CSP does not cover), so WebRTC is taken off its window before its own scripts run. This is best
// effort, not a boundary: the real boundary for WebRTC would be a browser policy on the viewing machine.
for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "RTCSessionDescription", "RTCIceCandidate"]) {
  try {
    Object.defineProperty(window, name, { value: undefined, writable: false, configurable: false });
  } catch {
    // a property this browser will not let go of stays as it is
  }
}

// A sandboxed page has an opaque origin, so the browser refuses `new Worker("worker.js")` even for
// the page's own file. A worker on the content origin is started from a blob instead, with a
// prelude that keeps its relative URLs pointing where the script really lives. Any other URL goes
// to the real constructor untouched.
{
  const RealWorker = window.Worker;
  const asBlob = (text: string) => URL.createObjectURL(new Blob([text], { type: "text/javascript" }));
  const release = (...urls: string[]) => setTimeout(() => urls.forEach((u) => URL.revokeObjectURL(u)), 30_000);

  // Runs first inside the worker. A blob worker's own base is the blob URL, so relative names are
  // resolved here against the script's real address.
  const prelude = (base: string) => `(()=>{const base=${JSON.stringify(base)};const abs=(u)=>new URL(String(u),base).href;
const imp=self.importScripts;if(imp)self.importScripts=(...u)=>imp.apply(self,u.map(abs));
const get=self.fetch;self.fetch=(i,o)=>get.call(self,typeof i==="string"||i instanceof URL?abs(i):i,o);
if(self.XMLHttpRequest){const open=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u,...r){return open.call(this,m,abs(u),...r);};}
try{Object.defineProperty(self,"location",{value:new URL(base),configurable:true});}catch{}})();`;

  // Read synchronously so `new Worker()` still returns a working object at once, as a page expects.
  const scriptText = (url: string) => {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", url, false);
    xhr.send();
    return xhr.status === 200 ? xhr.responseText : null;
  };

  // The script keeps a file of its own, so a "use strict" at its top still counts.
  const classicBlob = (url: string) => {
    const text = scriptText(url);
    if (text === null) return null;
    const source = asBlob(`${text}\n//# sourceURL=${url}`);
    const start = asBlob(`${prelude(url)}importScripts(${JSON.stringify(source)});`);
    release(source, start);
    return start;
  };

  if (typeof RealWorker === "function") {
    window.Worker = new Proxy(RealWorker, {
      construct(target, args, newTarget) {
        let blob: string | null = null;
        try {
          const url = new URL(String(args[0]), document.baseURI);
          // Chrome will not load a module worker from a blob in an opaque origin, so those are left be.
          if (url.origin === location.origin && args[1]?.type !== "module") blob = classicBlob(url.href);
        } catch {
          // an unreadable address or script: the real constructor reports it as it always would
        }
        return Reflect.construct(target, blob ? [blob, ...args.slice(1)] : args, newTarget);
      },
    });
  }
}

// The viewer's frame may only show the content origin, so a link to anywhere else would replace the
// page with the browser's "blocked" notice. Such a click is handed to the viewer shell, which opens
// it in a new tab. The page's own files and fragments navigate as usual, and a click the page
// handled itself is left alone.
{
  const outsideUrl = (link: Element) => {
    const href = link.getAttribute("href") ?? link.getAttribute("xlink:href");
    if (href === null) return null;
    try {
      const url = new URL(href, link.baseURI);
      return (url.protocol === "http:" || url.protocol === "https:") && url.origin !== location.origin ? url.href : null;
    } catch {
      return null;
    }
  };
  const onClick = (event: MouseEvent) => {
    if (event.defaultPrevented || window.parent === window) return;
    if (event.type === "auxclick" && event.button !== 1) return; // the middle button opens a tab too
    const link = event.composedPath().find((node): node is Element => node instanceof Element && node.matches("a, area"));
    if (!link || link.hasAttribute("download")) return;
    const url = outsideUrl(link);
    if (url === null) return;
    event.preventDefault();
    window.parent.postMessage({ type: "folio:open", url }, "*");
  };
  window.addEventListener("click", onClick);
  window.addEventListener("auxclick", onClick);
}
