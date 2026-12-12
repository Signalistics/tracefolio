import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { CapabilityError, NOT_SERVED, SERVED, configOf, declares, isDeclarable, parseCapabilities } from "../src/domain/capabilities";
import type { RunningServer } from "../src/server";
import { startQuietServer } from "./support/servers";

// Folio's page API types (runtime/types/*.d.ts) name exactly what Folio serves. Each runtime factory
// declares its type (runtime/src/caps/*.ts), so a method or a shape that drifts fails the typecheck.
// Here the names are held to the domain's lists (src/domain/capabilities.ts): at compile time the
// capability map is SERVED plus the built-in `permissions`, and the unserved names are NOT_SERVED plus
// `desktop`, which cannot be declared at all; at run time a page declaring every name is served SERVED
// and `permissions`, and nothing else.
type None<T extends never> = T;
type ServedNames = (typeof SERVED)[number] | "permissions";
type UnservedNames = (typeof NOT_SERVED)[number] | "desktop";
type MapHasNoOtherName = None<Exclude<keyof FolioCapabilities, ServedNames>>;
type MapHasEveryServedName = None<Exclude<ServedNames, keyof FolioCapabilities>>;
type UnservedTypeHasNoOtherName = None<Exclude<FolioUnservedCapability, UnservedNames>>;
type UnservedTypeHasEveryName = None<Exclude<UnservedNames, FolioUnservedCapability>>;

describe("the page API names", () => {
  test("permissions and desktop are the two names that cannot be declared", () => {
    expect(isDeclarable("permissions")).toBe(false);
    expect(isDeclarable("desktop")).toBe(false);
    expect([...SERVED, ...NOT_SERVED].every(isDeclarable)).toBe(true);
  });
});

describe("parseCapabilities", () => {
  const refused = (raw: unknown) => {
    try {
      parseCapabilities(raw);
    } catch (e) {
      expect(e).toBeInstanceOf(CapabilityError);
      expect((e as CapabilityError).code).toBe("bad_capabilities");
      return;
    }
    throw new Error(`accepted ${JSON.stringify(raw)}`);
  };

  test("accepts each served shape", () => {
    const caps = {
      artifact: { publish: false }, assets: { upload: "interact" }, downloads: true,
      files: { root: "docs", path: "guides" },
      mcp: { servers: { notes: ["search_notes", "get_note"] } },
      room: { topics: { chat: "interact", clear: "admin" } }, user: { scopes: ["profile", "email"] }, db: { rules: [] },
    };
    expect(parseCapabilities(caps)).toEqual(caps);
    expect(parseCapabilities({ self: {}, downloads: {}, room: true, assets: {}, user: {}, db: {} })).toEqual({ self: {}, downloads: {}, room: true, assets: {}, user: {}, db: {} });
    expect(parseCapabilities({})).toEqual({});
  });

  test("later-phase names are accepted and kept", () => {
    const caps = { sample: {}, comments: {}, dictation: {}, files: { root: "docs" }, mcp: { servers: { local: ["ping"] } }, tts: {} };
    expect(parseCapabilities(caps)).toEqual(caps);
  });

  test("declaring permissions or an unknown name is refused", () => {
    refused({ permissions: {} });
    refused({ nosuch: {} });
    refused({ db: {}, desktop: {} });
  });

  test("a value that is not an object is refused", () => {
    for (const raw of [null, [], "db", 3]) refused(raw);
    refused({ db: null });
    refused({ db: [] });
    refused({ db: "yes" });
    refused({ sample: 3 });
  });

  test("bad configs are refused", () => {
    refused({ assets: { upload: "view" } });
    refused({ assets: { upload: true } });
    refused({ artifact: { publish: "no" } });
    refused({ self: { publish: 0 } });
    refused({ downloads: false });
    refused({ downloads: { x: 1 } });
    refused({ user: { scopes: ["phone"] } });
    refused({ user: { scopes: "profile" } });
    refused({ db: { rules: {} } });
    refused({ room: false });
    refused({ room: { extra: 1 } });
    refused({ room: { topics: { "bad:name": "interact" } } });
    refused({ room: { topics: { chat: "view" } } });
    refused({ files: true });
    refused({ files: {} });
    refused({ files: { root: "docs", path: "../etc" } });
    refused({ files: { root: "docs", path: ".env" } });
    refused({ files: { root: "docs", extra: true } });
    refused({ mcp: true });
    refused({ mcp: {} });
    refused({ mcp: { servers: {} } });
    refused({ mcp: { servers: { notes: [] } } });
    refused({ mcp: { servers: { notes: ["*"] } } });
    refused({ mcp: { servers: { notes: ["search", "search"] } } });
  });

  test("self and artifact together refused", () => {
    refused({ self: { publish: false }, artifact: { publish: true } });
    refused({ self: {}, artifact: {} });
  });

  test("an inherited property name is not a declaration", () => {
    expect(declares({ db: {} }, "constructor")).toBe(false);
    expect(declares({ db: {} }, "toString")).toBe(false);
    expect(configOf({ db: {} }, "constructor")).toBeNull();
  });

  test("self and artifact are one name", () => {
    expect(declares({ self: {} }, "artifact")).toBe(true);
    expect(declares({ artifact: {} }, "self")).toBe(true);
    expect(declares({ db: {} }, "artifact")).toBe(false);
    expect(declares(null, "db")).toBe(false);
    expect(configOf({ self: { publish: false } }, "artifact")).toEqual({ publish: false });
    expect(configOf({ downloads: true }, "downloads")).toEqual({});
    expect(configOf({ db: {} }, "assets")).toBeNull();
    expect(configOf(null, "db")).toBeNull();
  });
});

describe("publishing declarations", () => {
  let dir: string;
  let srv: RunningServer;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "folio-caps-"));
    srv = startQuietServer(loadConfig({
      FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "k", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir, FOLIO_APP_PORT: "0", FOLIO_CONTENT_PORT: "0",
    }));
  });
  afterEach(async () => {
    srv.stop();
    await rm(dir, { recursive: true, force: true });
  });

  const bob = { "Folio-Gateway-Key": "k", "Remote-User": "bob" };
  const publish = (capabilities: unknown, path = "/api/artifacts") => {
    const form = new FormData();
    if (path === "/api/artifacts") form.set("page", "<p>x</p>");
    else form.set("base_version", "1");
    form.set("capabilities", JSON.stringify(capabilities));
    return fetch(`http://127.0.0.1:${srv.app.port}${path}`, { method: "POST", headers: bob, body: form });
  };
  const refusal = async (res: Response) => {
    expect(res.status).toBe(400);
    return ((await res.json()) as { error: { code: string } }).error.code;
  };

  test("a page that declares every name is served exactly the served names and permissions", async () => {
    // `self` and `artifact` are one declaration, so only `artifact` is sent; both names are served.
    const validConfigFor = (name: string) =>
      name === "files" ? { root: "docs" } : name === "mcp" ? { servers: { local: ["ping"] } } : {};
    const declared = Object.fromEntries([...SERVED, ...NOT_SERVED].filter((name) => name !== "self").map((name) => [name, validConfigFor(name)]));
    const res = await publish(declared);
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    const init = (await (await fetch(`http://127.0.0.1:${srv.app.port}/api/artifacts/${id}/runtime?v=1`, { headers: bob })).json()) as { serve: string[] };
    expect([...init.serve].sort()).toEqual([...SERVED, "permissions"].sort());
  });

  test("declaring permissions is refused", async () => {
    expect(await refusal(await publish({ permissions: {} }))).toBe("bad_capabilities");
  });

  test("an unknown name is refused", async () => {
    expect(await refusal(await publish({ nosuch: {} }))).toBe("bad_capabilities");
  });

  test("self and artifact together are refused", async () => {
    expect(await refusal(await publish({ self: {}, artifact: {} }))).toBe("bad_capabilities");
  });

  test("a bad assets upload level is refused, on a republish too", async () => {
    expect(await refusal(await publish({ assets: { upload: "view" } }))).toBe("bad_capabilities");
    const { id } = (await (await publish({ db: {} })).json()) as { id: string };
    expect(await refusal(await publish({ assets: { upload: "view" } }, `/api/artifacts/${id}/versions`))).toBe("bad_capabilities");
  });

  test("later-phase names are stored, and GET shows them", async () => {
    const res = await publish({ sample: {}, db: { rules: [] } });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    const shown = (await (await fetch(`http://127.0.0.1:${srv.app.port}/api/artifacts/${id}`, { headers: bob })).json()) as { capabilities: unknown };
    expect(shown.capabilities).toEqual({ sample: {}, db: { rules: [] } });
  });
});
