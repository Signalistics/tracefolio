// Test support: a real Folio server on kernel-chosen ports with public origins that point at them,
// so a browser (or the export renderer) can load pages from it, and a publish helper over HTTP.
import { expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../../src/config";
import { startServer, type RunningServer } from "../../src/server";

export const GATEWAY = { "Folio-Gateway-Key": "gw-key", "Remote-User": "bob" };

// An update URL on this machine where nothing answers, for a server run as its own process (the
// offline preload does not reach it): its check at start fails at once instead of asking GitHub.
export const OFFLINE_UPDATE_URL = "http://127.0.0.1:9/releases/latest";

export type Running = { cfg: Config; srv: RunningServer; dir: string; app: string; content: string };

// The CSP and the iframe src are built from the public origins, so the ports must be known before
// the servers start: ask the kernel for two free ones, then hand them to the config.
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

// `publicContent` names the content origin pages are told to use; by default it is the loopback address,
// so a browser can reach it. A test can name a host that does not resolve, as a public name would offline.
// The server's thumbnail maker runs only when `thumbnails` is set (see startQuietServer).
export async function start(
  extraEnv: Record<string, string> = {}, publicContent = (port: number) => `http://127.0.0.1:${port}`,
  opts: Parameters<typeof loadConfig>[1] = {}, { thumbnails = false }: { thumbnails?: boolean } = {},
): Promise<Running> {
  const dir = await mkdtemp(join(tmpdir(), "folio-e2e-"));
  const [appPort, contentPort] = [await freePort(), await freePort()];
  const app = `http://127.0.0.1:${appPort}`;
  const content = publicContent(contentPort);
  const cfg = loadConfig({
    FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "gw-key", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir,
    FOLIO_APP_PORT: String(appPort), FOLIO_CONTENT_PORT: String(contentPort),
    FOLIO_PUBLIC_APP_ORIGIN: app, FOLIO_PUBLIC_CONTENT_ORIGIN: content,
    ...extraEnv,
  }, opts);
  return { cfg, srv: thumbnails ? startServer(cfg) : startQuietServer(cfg), dir, app, content };
}

// startServer with its thumbnail maker stopped before it renders anything: a test that publishes must
// not find a background render holding an export slot or Chrome, or making the server's stop wait.
// The maker's first look happens at start, but it renders only after its turn in the export queue,
// and by then it has been told to stop.
export function startQuietServer(cfg: Config): RunningServer {
  const srv = startServer(cfg);
  void srv.thumbnails.stop();
  return srv;
}

export async function stop(r: Running | undefined): Promise<void> {
  if (!r) return;
  await r.srv.stop();
  await rm(r.dir, { recursive: true, force: true });
}

export async function publish(
  r: Running, page: string, fields: Record<string, string> = {}, files: Record<string, string | Blob> = {},
  headers: Record<string, string> = GATEWAY,
): Promise<string> {
  const form = new FormData();
  form.set("page", page);
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  for (const [path, v] of Object.entries(files)) form.set(`file:${path}`, typeof v === "string" ? new File([v], "f") : v);
  const res = await fetch(`${r.app}/api/artifacts`, { method: "POST", headers, body: form });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

// Runs src/server.ts as a process with exactly `env` (plus OFFLINE_UPDATE_URL unless `env` names another
// FOLIO_UPDATE_URL), and returns everything it printed to stdout. Its start-up lines come in a row; once
// `marker` has been printed, any later line gets a moment to arrive, then the process is stopped with
// SIGTERM and read to the end.
export async function startupOutput(env: Record<string, string>, marker: string): Promise<string> {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "..", "src", "server.ts")], {
    stdout: "pipe", stderr: "pipe", env: { FOLIO_UPDATE_URL: OFFLINE_UPDATE_URL, ...env },
  });
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + 20_000;
  while (!text.includes(marker) && Date.now() < deadline) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value);
  }
  await Bun.sleep(300);
  proc.kill("SIGTERM");
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value);
  }
  await proc.exited;
  expect(text).toContain(marker);
  return text;
}
