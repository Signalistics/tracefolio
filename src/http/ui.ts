// HTTP for the app port's own pages: the gallery, the viewer shell, the account, models, people, sign-in
// and welcome pages and their static files in src/ui.
// The pages only display what the API returns. Their headers keep them unframeable and free of
// inline code, and the viewer's iframe sandbox comes from the one shared token list.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config";
import { escapeHtml } from "../domain/skeleton";
import { SANDBOX_TOKENS } from "./sandbox";

const UI_DIR = join(import.meta.dir, "..", "ui");
// Domain files the shell imports as modules, served from where they live (never copied into src/ui), by flat name.
const DOMAIN_FILES: Record<string, string> = { "tabid.js": join(import.meta.dir, "..", "domain", "tabid.js") };
const SANDBOX_PLACEHOLDER = "{{FOLIO_SANDBOX}}";
const NEXT_PLACEHOLDER = "{{FOLIO_NEXT}}";
// Flat names only, so a request can never leave src/ui.
const STATIC_FILE = /^([a-z0-9-]+)\.(css|js|svg)$/;
const STATIC_TYPES: Record<string, string> = {
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  svg: "image/svg+xml",
};
const HTML = "text/html; charset=utf-8";

function pageHeaders(cfg: Config): Record<string, string> {
  const content = cfg.publicContentOrigin;
  return {
    "Content-Security-Policy":
      `default-src 'self'; frame-src ${content}; connect-src 'self' ${content}; img-src 'self' data: ${content}; ` +
      "style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-cache",
  };
}

export type UiPages = {
  gallery: () => Response;
  viewer: () => Response;
  signin: (next: string) => Response;
  welcome: () => Response;
  account: () => Response;
  models: () => Response;
  people: () => Response;
  webhooks: () => Response;
  unauthorized: () => Response;
  file: (name: string) => Promise<Response | null>;
};

// The pages are read once, when the server starts; the viewer gets its sandbox list filled in, the
// sign-in page the path to return to (which the caller has checked).
export function uiPages(cfg: Config): UiPages {
  const headers = pageHeaders(cfg);
  const gallery = readFileSync(join(UI_DIR, "gallery.html"), "utf8");
  const viewerTemplate = readFileSync(join(UI_DIR, "viewer.html"), "utf8");
  if (!viewerTemplate.includes(SANDBOX_PLACEHOLDER)) throw new Error(`viewer.html must carry ${SANDBOX_PLACEHOLDER}`);
  const viewer = viewerTemplate.replaceAll(SANDBOX_PLACEHOLDER, SANDBOX_TOKENS);
  const signin = readFileSync(join(UI_DIR, "signin.html"), "utf8");
  if (!signin.includes(NEXT_PLACEHOLDER)) throw new Error(`signin.html must carry ${NEXT_PLACEHOLDER}`);
  const welcome = readFileSync(join(UI_DIR, "welcome.html"), "utf8");
  const account = readFileSync(join(UI_DIR, "account.html"), "utf8");
  const models = readFileSync(join(UI_DIR, "models.html"), "utf8");
  const people = readFileSync(join(UI_DIR, "people.html"), "utf8");
  const webhooks = readFileSync(join(UI_DIR, "webhooks.html"), "utf8");
  const html = (body: string, status = 200) => new Response(body, { status, headers: { ...headers, "Content-Type": HTML } });

  return {
    gallery: () => html(gallery),
    viewer: () => html(viewer),
    signin: (next) => html(signin.replaceAll(NEXT_PLACEHOLDER, escapeHtml(next))),
    welcome: () => html(welcome),
    account: () => html(account),
    models: () => html(models),
    people: () => html(people),
    webhooks: () => html(webhooks),
    unauthorized: () =>
      html("<!doctype html><meta charset=utf-8><title>Sign in</title><p>Sign in to TraceFolio to see this page.</p>", 401),
    file: async (name) => {
      const m = STATIC_FILE.exec(name);
      if (!m) return null;
      const file = Bun.file(Object.hasOwn(DOMAIN_FILES, name) ? DOMAIN_FILES[name]! : join(UI_DIR, name));
      if (!(await file.exists())) return null;
      return new Response(file, { headers: { ...headers, "Content-Type": STATIC_TYPES[m[2]!]! } });
    },
  };
}
