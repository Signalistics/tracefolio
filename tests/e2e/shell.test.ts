// End-to-end: the gallery and the viewer shell in real headless Chrome. The shell is the boundary
// between an untrusted page and the viewer's session, so these drive the actual browser sandbox.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { SANDBOX_TOKENS } from "../../src/http/sandbox";
import { GATEWAY, publish, start, stop, type Running } from "../support/servers";

const WAIT_MS = 10_000;
setDefaultTimeout(30_000); // a browser round trip plus WAIT_MS of polling

let main: Running;
let short: Running; // view tokens last one second
let browser: Browser;

beforeAll(async () => {
  main = await start();
  short = await start({ FOLIO_VIEW_TOKEN_TTL: "1" });
  browser = await puppeteer.launch({ executablePath: main.cfg.chromePath!, headless: true });
});

afterAll(async () => {
  await browser?.close();
  await stop(main);
  await stop(short);
});

// A fresh tab signed in through the gateway, collecting every console line (the frame's included).
// Identity goes on app-origin requests only, as Caddy adds it: setExtraHTTPHeaders would put the
// headers on cross-origin requests too, and Chrome then preflights them, which no real viewer sends.
async function openTab(r: Running): Promise<{ page: Page; lines: string[] }> {
  const page = await browser.newPage();
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    if (req.isInterceptResolutionHandled()) return;
    const toApp = req.url().startsWith(`${r.app}/`);
    void req.continue(toApp ? { headers: { ...req.headers(), ...GATEWAY } } : undefined);
  });
  const lines: string[] = [];
  page.on("console", (msg) => lines.push(msg.text()));
  return { page, lines };
}

async function lineStarting(lines: string[], prefix: string): Promise<string> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const hit = lines.find((l) => l.startsWith(prefix));
    if (hit !== undefined) return hit.slice(prefix.length);
    await Bun.sleep(50);
  }
  throw new Error(`no console line starting ${prefix}; saw ${JSON.stringify(lines)}`);
}

// The text the framed page shows, read through puppeteer's handle on the cross-origin frame.
async function frameText(page: Page): Promise<string> {
  const handle = await page.waitForSelector("#folio-frame", { timeout: WAIT_MS });
  const frame = await handle!.contentFrame();
  return frame ? await frame.evaluate(() => document.body?.innerText ?? "") : "";
}

async function waitForFrameText(page: Page, want: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  let seen = "";
  while (Date.now() < deadline) {
    try {
      seen = await frameText(page);
      if (seen.includes(want)) return;
    } catch {
      // the frame is navigating; try again
    }
    await Bun.sleep(100);
  }
  throw new Error(`frame never showed ${JSON.stringify(want)}; last saw ${JSON.stringify(seen)}`);
}

describe("gallery", () => {
  test("gallery lists published", async () => {
    await publish(main, "<title>Alpha report</title><p>a</p>", { description: "first one", icon: "chart" });
    await publish(main, "<title>Beta notes</title><p>b</p>");
    const { page } = await openTab(main);
    try {
      await page.goto(`${main.app}/`);
      await page.waitForFunction(() => document.querySelectorAll(".card").length >= 2, { timeout: WAIT_MS });
      const titles = await page.$$eval(".card .card-title", (els) => els.map((e) => e.textContent));
      expect(titles).toContain("Alpha report");
      expect(titles).toContain("Beta notes");
      const active = await page.$eval("[role=tab][aria-selected=true]", (e) => e.textContent);
      expect(active).toBe("Mine");
      const alpha = await page.$$eval(".card", (els) =>
        els.map((e) => e.textContent ?? "").find((t) => t.includes("Alpha report")),
      );
      expect(alpha).toContain("first one");
      expect(alpha).not.toContain("chart");
      expect(await page.title()).toBe("TraceFolio");
      expect(await page.$eval(".wordmark", (e) => e.textContent)).toBe("TraceFolio");
    } finally {
      await page.close();
    }
  });
});

describe("viewer shell", () => {
  test("iframe sandbox exact", async () => {
    const id = await publish(main, "<title>Sandboxed</title><p>inside</p>");
    const { page } = await openTab(main);
    try {
      await page.goto(`${main.app}/a/${id}`);
      await waitForFrameText(page, "inside");
      const sandbox = await page.$eval("#folio-frame", (e) => e.getAttribute("sandbox"));
      expect(sandbox).toBe(SANDBOX_TOKENS);
      expect(await page.title()).toBe("Sandboxed · TraceFolio");
      expect(await page.$eval(".bar-title a", (e) => e.textContent)).toBe("← TraceFolio");
      expect(sandbox).not.toContain("allow-same-origin");
      const src = await page.$eval("#folio-frame", (e) => e.getAttribute("src"));
      expect(src!.startsWith(`${main.content}/v/`)).toBe(true);
      for (const hook of ["#folio-bar", "#folio-version", "#folio-share", "#folio-export"]) {
        expect(await page.$(hook)).not.toBeNull();
      }
    } finally {
      await page.close();
    }
  });

  test("export menu offers the five formats for the version on screen", async () => {
    const id = await publish(main, "<title>Exportable</title><p>one</p>");
    const second = new FormData();
    second.set("page", "<title>Exportable</title><p>two</p>");
    second.set("base_version", "1");
    expect((await fetch(`${main.app}/api/artifacts/${id}/versions`, { method: "POST", headers: GATEWAY, body: second })).status).toBe(200);

    const menu = async (path: string) => {
      const { page } = await openTab(main);
      try {
        await page.goto(`${main.app}${path}`);
        await page.waitForSelector("#folio-export:not([hidden])", { timeout: WAIT_MS });
        return await page.$$eval("#folio-export a[data-format]:not([hidden])", (els) =>
          els.map((e) => [e.textContent, e.getAttribute("href"), e.hasAttribute("download")]));
      } finally {
        await page.close();
      }
    };
    const formats: [string, string][] = [["PDF", "pdf"], ["PNG image", "png"], ["Markdown", "md"], ["Word (.docx)", "docx"], ["Single HTML file", "html"], ["Zip bundle", "zip"]];
    const want = (n: number) => formats.map(([label, format]) => [label, `/api/artifacts/${id}/export?format=${format}&v=${n}`, true]);
    expect(await menu(`/a/${id}`)).toEqual(want(2));
    expect(await menu(`/a/${id}?v=1`)).toEqual(want(1));
  });

  test("page cannot reach the app", async () => {
    const id = await publish(
      main,
      `<title>Escape</title><script>
      (async () => {
        const out = {};
        try { await fetch(${JSON.stringify(`${main.app}/api/artifacts`)}); out.fetch = "ok"; } catch (e) { out.fetch = e.name; }
        try { out.parent = String(parent.document.title); } catch (e) { out.parent = e.name; }
        console.log("folio-test-reach:" + JSON.stringify(out));
      })();
      </script>`,
    );
    const { page, lines } = await openTab(main);
    try {
      await page.goto(`${main.app}/a/${id}`);
      const out = JSON.parse(await lineStarting(lines, "folio-test-reach:"));
      expect(out).toEqual({ fetch: "TypeError", parent: "SecurityError" });
    } finally {
      await page.close();
    }
  });

  // The runtime takes WebRTC off the page's window, so a plain constructor call fails. Nothing more is
  // claimed: a child frame hands a hostile page a fresh constructor.
  test("a page script cannot construct a peer connection", async () => {
    let packets = 0;
    const udp = await Bun.udpSocket({ hostname: "127.0.0.1", port: 0, socket: { data: () => void packets++ } });
    const id = await publish(
      main,
      `<title>Peer</title><script>
      (async () => {
        const kinds = ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "RTCSessionDescription", "RTCIceCandidate"];
        let seen;
        try {
          const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${udp.port}" }] });
          pc.createDataChannel("x");
          await pc.setLocalDescription(await pc.createOffer());
          seen = "offer-ok";
        } catch (e) { seen = e.name; }
        await new Promise((r) => setTimeout(r, 1500));
        console.log("folio-test-rtc:" + JSON.stringify({ seen, types: kinds.map((k) => typeof window[k]), claude: Object.isFrozen(window.claude) }));
      })();
      </script>`,
    );
    const { page, lines } = await openTab(main);
    try {
      await page.goto(`${main.app}/a/${id}`);
      const out = JSON.parse(await lineStarting(lines, "folio-test-rtc:"));
      expect(out).toEqual({ seen: "TypeError", types: Array(5).fill("undefined"), claude: true });
      expect(packets).toBe(0);
    } finally {
      await page.close();
      udp.close();
    }
  });

  test("page cannot call out", async () => {
    const id = await publish(
      main,
      `<title>Outbound</title><script>
      document.addEventListener("securitypolicyviolation", (e) =>
        console.log("folio-test-csp:" + JSON.stringify({ uri: e.blockedURI, directive: e.effectiveDirective })));
      fetch("https://example.com").then(
        () => console.log("folio-test-out:ok"),
        (e) => console.log("folio-test-out:" + e.name));
      </script>`,
    );
    const { page, lines } = await openTab(main);
    try {
      await page.goto(`${main.app}/a/${id}`);
      expect(await lineStarting(lines, "folio-test-out:")).toBe("TypeError");
      const violation = JSON.parse(await lineStarting(lines, "folio-test-csp:"));
      expect(violation.directive).toBe("connect-src");
      expect(violation.uri).toContain("example.com");
    } finally {
      await page.close();
    }
  });

  test("own data.json loads", async () => {
    const id = await publish(
      main,
      `<title>Data</title><script>
      fetch("data.json").then((r) => r.json()).then(
        (d) => console.log("folio-test-data:" + d.answer),
        (e) => console.log("folio-test-data:failed " + e.name));
      </script>`,
      {},
      { "data.json": JSON.stringify({ answer: 42 }) },
    );
    const { page, lines } = await openTab(main);
    try {
      await page.goto(`${main.app}/a/${id}`);
      expect(await lineStarting(lines, "folio-test-data:")).toBe("42");
    } finally {
      await page.close();
    }
  });

  test("own data.json loads with a non-simple header", async () => {
    // jQuery's $.getJSON adds X-Requested-With, which makes the browser preflight the request.
    const id = await publish(
      main,
      `<title>Data</title><script>
      fetch("data.json", { headers: { "X-Requested-With": "XMLHttpRequest" } }).then((r) => r.json()).then(
        (d) => console.log("folio-test-preflight:" + d.answer),
        (e) => console.log("folio-test-preflight:failed " + e.name));
      </script>`,
      {},
      { "data.json": JSON.stringify({ answer: 42 }) },
    );
    const { page, lines } = await openTab(main);
    try {
      await page.goto(`${main.app}/a/${id}`);
      expect(await lineStarting(lines, "folio-test-preflight:")).toBe("42");
    } finally {
      await page.close();
    }
  });

  test("shell refreshes expired token", async () => {
    const id = await publish(short, "<title>Short lived</title><p>still here</p>");
    const { page } = await openTab(short);
    const mints: string[] = [];
    page.on("request", (req) => {
      if (req.method() === "POST" && req.url().includes("/view-token")) mints.push(req.url());
    });
    try {
      await page.goto(`${short.app}/a/${id}`);
      await waitForFrameText(page, "still here");
      const first = await page.$eval("#folio-frame", (e) => e.getAttribute("src"));
      await Bun.sleep(2000);
      // The first link and renewals every half-second: nothing else mints while the page sits.
      expect(mints.length).toBeGreaterThanOrEqual(3);
      // The shell has the page save its storage first, then moves the frame to the newest link, so the new
      // src follows the click by a moment (not in the same task, as it once did).
      await page.evaluate(() => document.querySelector<HTMLButtonElement>("#folio-reload")!.click());
      await page.waitForFunction((old) => document.querySelector("#folio-frame")!.getAttribute("src") !== old, { timeout: WAIT_MS }, first);
      const deadline = Date.now() + WAIT_MS;
      while ((await (await page.$("#folio-frame"))!.contentFrame())!.url() === first && Date.now() < deadline) await Bun.sleep(50);
      await waitForFrameText(page, "still here");
      expect((await (await page.$("#folio-frame"))!.contentFrame())!.url()).not.toBe(first);
    } finally {
      await page.close();
    }
  });

  test("a frame that loads an expired link recovers on its own", async () => {
    const id = await publish(short, "<title>Short lived</title><p>back again</p>");
    const { page } = await openTab(short);
    try {
      await page.goto(`${short.app}/a/${id}`);
      await waitForFrameText(page, "back again");
      const stale = await page.$eval("#folio-frame", (e) => e.getAttribute("src")!);
      await Bun.sleep(2000);
      expect((await fetch(stale, { method: "HEAD" })).status).toBe(401);
      // What a page reloading itself, or a laptop waking from sleep, would do: load the old link.
      await page.$eval("#folio-frame", (e, src) => e.setAttribute("src", src), stale);
      await page.waitForFunction(
        (old) => document.querySelector("#folio-frame")!.getAttribute("src") !== old,
        { timeout: WAIT_MS },
        stale,
      );
      await waitForFrameText(page, "back again");
    } finally {
      await page.close();
    }
  });

  test("an id that is not valid percent-encoding shows not found", async () => {
    const { page } = await openTab(main);
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    try {
      await page.goto(`${main.app}/a/%E0`);
      await page.waitForFunction(() => document.querySelector("#folio-title")?.textContent === "Not found", { timeout: WAIT_MS });
      expect(await page.$eval("#folio-frame", (e) => e.getAttribute("src"))).toBeNull();
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  test("unknown artifact shows not found", async () => {
    const { page } = await openTab(main);
    try {
      await page.goto(`${main.app}/a/doesNotExist000000000`);
      await page.waitForFunction(
        () => document.querySelector("#folio-bar") !== null && document.body.innerText.toLowerCase().includes("not found"),
        { timeout: WAIT_MS },
      );
      expect(await page.$eval("#folio-frame", (e) => e.getAttribute("src"))).toBeNull();
    } finally {
      await page.close();
    }
  });
});

describe("app pages", () => {
  test("headers and identity", async () => {
    for (const path of ["/", "/models"]) {
      const res = await fetch(`${main.app}${path}`, { headers: GATEWAY });
      expect(res.status, path).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(res.headers.get("content-security-policy")).toBe(
        `default-src 'self'; frame-src ${main.content}; connect-src 'self' ${main.content}; ` +
          `img-src 'self' data: ${main.content}; style-src 'self'; script-src 'self'; ` +
          "frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      );
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    }

    for (const path of ["/a/anything", "/models"]) {
      const anon = await fetch(`${main.app}${path}`);
      expect(anon.status, path).toBe(401);
      expect(anon.headers.get("content-type")).toBe("text/html; charset=utf-8");
    }

    for (const name of ["shell.js", "models.js", "picker.js", "dom.js", "theme.js", "nav.js"]) {
      const js = await fetch(`${main.app}/ui/${name}`);
      expect(js.status, name).toBe(200);
      expect(js.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    }
    expect((await fetch(`${main.app}/ui/../config.ts`)).status).toBe(404);
    expect((await fetch(`${main.app}/ui/missing.js`)).status).toBe(404);
    expect((await fetch(`${main.app}/ui/%2e%2e%2fconfig.ts`)).status).toBe(404);
  });
});
