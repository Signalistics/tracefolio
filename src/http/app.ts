// HTTP routing for the app port: composes the route modules under ./routes/*, owns core artifact
// CRUD/export/file/events/thumbnail routes, and serves the app UI pages (http/ui.ts).
import type { Database } from "bun:sqlite";
import { serveList } from "../bridge/dispatch";
import type { Config } from "../config";
import {
  ACTION_LEVELS, GRANT_LEVELS, actingUser, atLeast, collectionLevelFor, levelFor, listCollectionGrants, listGrants, ownerOf, setGrants, type Grant,
} from "../domain/access";
import { WELCOME_PATH, personExists } from "../domain/accounts";
import {
  accessEpoch, createArtifact, getArtifact, getVersion, listArtifacts, listVersions, publishVersion, restoreArtifact,
  trashArtifact,
} from "../domain/artifacts";
import { assertCanAddToCollection, collectionIdsInScope, describeCollection, getCollection, listCollections, visibleCollectionRefs } from "../domain/collections";
import { openCounts } from "../domain/comments";
import { diffVersions } from "../domain/diff";
import { actor, resolveViewer, type Viewer } from "../domain/identity";
import { recordPerson } from "../domain/people";
import { isPinned, pin, unpin } from "../domain/pins";
import { INDEX_FILE, PAGE_PREFIX } from "../domain/paths";
import { SCOPES, defaultScope, idsInScope, type Scope } from "../domain/scopes";
import { reindexArtifact, searchArtifactIds } from "../domain/search";
import { listAllTagsForIds, listTagsForArtifact, listTagsForArtifacts, setArtifactTags } from "../domain/tags";
import { createThrottle } from "../domain/throttle";
import { currentThumbs, thumbOf } from "../domain/thumbnails";
import type { VideoTranscoder } from "../domain/transcode";
import { isObject } from "../domain/values";
import { issueViewToken } from "../domain/viewtoken";
import { FORMATS, PAPERS, exportArtifact, type Format, type Paper } from "../export";
import { importBundle } from "../export/bundle";
import type { ThumbnailMaker } from "../export/thumbnail";
import { blobPath, hasBlob } from "../store/blobs";
import { HttpError, toResponse } from "./errors";
import { eventStream } from "./events";
import {
  DEFAULT_LIMIT, MAX_LIMIT, SCALAR_FIELDS, TYPE_NAME, badRequest, byMethod, checkSameSite, clientAddress,
  integerParam, json, nonNegIntParam, notFound, openedElsewhere, readFields, readJson, readUpload, requireBoundedBody,
  requireLevel, safeNext, type AddressSource, type AppContext,
} from "./helpers";
import { serveBlob } from "./ranges";
import { createAssetsRoutes } from "./routes/assets";
import { createAuthRoutes } from "./routes/auth";
import { createCollectionsRoutes } from "./routes/collections";
import { createCommentsRoutes } from "./routes/comments";
import { createModelsRoutes } from "./routes/models";
import { createRuntimeRoutes } from "./routes/runtime";
import { createUpdatesRoutes } from "./routes/updates";
import { createWebhooksRoutes } from "./routes/webhooks";
import { uiPages } from "./ui";

export { clientAddress, safeNext, type AddressSource } from "./helpers";

// `restartForUpdate` is asked once an update is installed, after which the response still goes out;
// it says whether the process restarts (the server's, which knows if systemd will start it again).
// `thumbnails` is the server's background maker: woken by each new version, asked whether it can work.
export function appHandler(
  db: Database, cfg: Config, restartForUpdate: (to: string) => boolean = () => false,
  thumbnails: Pick<ThumbnailMaker, "wake" | "available"> = { wake() {}, available: () => false },
  transcoder?: Pick<VideoTranscoder, "enqueue">,
): (req: Request, server: AddressSource) => Promise<Response> {
  const ui = uiPages(cfg);
  const builtin = cfg.auth === "builtin";
  const throttle = createThrottle(); // this server's own sign-in limits
  const artifactUrl = (id: string): string => `${cfg.publicAppOrigin}/a/${id}`;
  const collectionUrl = (id: string): string => `${cfg.publicAppOrigin}/c/${id}`;

  const ctx: AppContext = {
    db, cfg, builtin, throttle, artifactUrl, collectionUrl, restartForUpdate, thumbnails, transcoder,
  };

  const { signin, welcome, welcomeCheck, signout, requireBuiltin, account, people } = createAuthRoutes(ctx);
  const { updates } = createUpdatesRoutes(ctx);
  const { models } = createModelsRoutes(ctx);
  const { webhooks } = createWebhooksRoutes(ctx);
  const { comments, waiting, openCommentsOf } = createCommentsRoutes(ctx);
  const { collectionJson, collectionsRoute, putArtifactCollection } = createCollectionsRoutes(ctx);
  const {
    runtimeInit, runtimeCall, listPermissionsRoute, setPermissionRoute, sampleRoute, ttsRoute, dictationRoute, roomRoute,
  } = createRuntimeRoutes(ctx);
  const {
    uploadAssetRoute, createVideoArtifactRoute, createTypedArtifactRoute, startUploadRoute, uploadStatusRoute,
    putUploadChunkRoute, deleteUploadRoute, listAssetsRoute, deleteAssetRoute, downloadCheck,
  } = createAssetsRoutes(ctx);

  const create = async (req: Request, viewer: Viewer): Promise<Response> => {
    const upload = await readUpload(req, false);
    if (upload.page === undefined) throw badRequest("a new artifact needs a `page` part");
    if (upload.collectionId !== undefined) assertCanAddToCollection(db, viewer, upload.collectionId);
    const { id, version } = await createArtifact(db, cfg, {
      owner: actingUser(viewer), author: actor(viewer), page: upload.page, files: upload.files, type: upload.type,
      collectionId: upload.collectionId ?? null, ...upload.details,
    });
    thumbnails.wake();
    return json({ id, version, url: artifactUrl(id) }, 201);
  };

  const importZip = async (req: Request, viewer: Viewer): Promise<Response> => {
    if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/zip")) {
      throw badRequest("send the zip as application/zip");
    }
    requireBoundedBody(req);
    const { id } = await importBundle(db, cfg, actingUser(viewer), actor(viewer), await req.bytes());
    thumbnails.wake();
    return json({ id, version: 1, url: artifactUrl(id) }, 201);
  };

  const list = (url: URL, viewer: Viewer): Response => {
    const scope = url.searchParams.get("scope") ?? "mine";
    if (!(SCOPES as readonly string[]).includes(scope)) throw badRequest(`scope must be one of ${SCOPES.join(", ")}`);
    const limit = integerParam(url.searchParams.get("limit"), "limit") ?? DEFAULT_LIMIT;
    if (limit > MAX_LIMIT) throw badRequest(`limit is at most ${MAX_LIMIT}`);
    const collectionParam = url.searchParams.get("collection");
    const unfiled = url.searchParams.get("unfiled") === "1" || url.searchParams.get("unfiled") === "true";
    let listIds: string[];
    let collectionId: string | undefined;
    let excludeCollectionIds: string[] | undefined;
    let activeCollectionOwner: string | null = null;
    if (collectionParam !== null && collectionParam !== "") {
      if (collectionLevelFor(db, viewer, collectionParam) === null) throw notFound();
      activeCollectionOwner = getCollection(db, collectionParam)?.owner ?? null;
      listIds = idsInScope(db, viewer, "all");
      collectionId = collectionParam;
    } else {
      listIds = idsInScope(db, viewer, scope as Scope);
      if (unfiled) excludeCollectionIds = collectionIdsInScope(db, viewer, scope as Scope);
    }
    const q = url.searchParams.get("q") ?? undefined;
    const typeParam = url.searchParams.get("type") ?? undefined;
    if (typeParam !== undefined && !TYPE_NAME.test(typeParam)) throw badRequest("invalid type filter");
    const tagParam = url.searchParams.get("tag")?.trim().toLowerCase() || undefined;
    const sortParam = url.searchParams.get("sort") ?? "updated";
    if (sortParam !== "updated" && sortParam !== "created" && sortParam !== "title") {
      throw badRequest("sort must be one of updated, created, title");
    }
    const ftsIds = q && q.trim() ? (searchArtifactIds(db, q) ?? undefined) : undefined;
    const { items, next } = listArtifacts(db, listIds, {
      q,
      ftsIds,
      type: typeParam,
      tag: tagParam,
      sort: sortParam,
      limit,
      cursor: url.searchParams.get("cursor") ?? undefined,
      collectionId,
      excludeCollectionIds,
    });
    const thumbs = currentThumbs(db, items.map((a) => a.id));
    const counts = openCounts(db, viewer, items.map((a) => a.id));
    const tagsById = listTagsForArtifacts(db, items.map((a) => a.id));
    const availableTags = listAllTagsForIds(db, listIds);
    const colRefs = visibleCollectionRefs(db, viewer, items.map((a) => a.collectionId));
    const me = actingUser(viewer);
    const thumbnail = (id: string) => {
      const n = thumbs.get(id);
      return n === undefined ? null : `/api/artifacts/${id}/thumbnail/${n}`;
    };
    return json({
      items: items.map((a) => {
        const col = a.collectionId === null ? null : (colRefs.get(a.collectionId) ?? null);
        return {
          ...a,
          tags: tagsById.get(a.id) ?? [],
          collectionId: col?.id ?? null,
          collection: col ? { id: col.id, title: col.title, url: collectionUrl(col.id) } : null,
          canMove: a.owner === me,
          canRemoveFromCollection: col !== null && (a.owner === me || (activeCollectionOwner !== null && activeCollectionOwner === me)),
          url: artifactUrl(a.id),
          thumbnail: thumbnail(a.id),
          ...openCommentsOf(counts, a.id),
        };
      }),
      availableTags,
      next,
      thumbnails: thumbnails.available(),
    });
  };

  const show = (url: URL, id: string, viewer: Viewer): Response => {
    const level = requireLevel(db, viewer, id, "view");
    const version = getVersion(db, id, integerParam(url.searchParams.get("v"), "v"));
    if (!version) throw notFound();
    const artifact = getArtifact(db, id)!;
    const colSummary = artifact.collectionId === null ? null : describeCollection(db, viewer, artifact.collectionId);
    const me = actingUser(viewer);
    const sanitizedArtifact = { ...artifact, collectionId: colSummary?.id ?? null, tags: listTagsForArtifact(db, id) };
    return json({
      artifact: sanitizedArtifact,
      collection: colSummary
        ? {
            id: colSummary.id,
            title: colSummary.title,
            url: collectionUrl(colSummary.id),
            shared: colSummary.shared,
            breadcrumbs: colSummary.breadcrumbs,
            ...(colSummary.canManage ? { grants: listCollectionGrants(db, colSummary.id) } : {}),
          }
        : null,
      canMove: level === "owner",
      canRemoveFromCollection: colSummary !== null && (level === "owner" || colSummary.owner === me),
      versions: listVersions(db, id),
      manifestVersion: version.n,
      manifest: version.manifest,
      capabilities: version.capabilities,
      level,
      canEdit: atLeast(level, ACTION_LEVELS["files.write"]),
      pinned: isPinned(db, me, id),
      ...openCommentsOf(openCounts(db, viewer, [id]), id),
      ...(level === "owner" ? { grants: listGrants(db, id), grantLevels: GRANT_LEVELS } : {}),
    });
  };

  const publish = async (req: Request, id: string, viewer: Viewer): Promise<Response> => {
    requireLevel(db, viewer, id, ACTION_LEVELS["files.write"]);
    const upload = await readUpload(req, true);
    if (upload.baseVersion === undefined) throw badRequest("base_version is required");
    const result = await publishVersion(db, cfg, id, {
      author: actor(viewer), baseVersion: upload.baseVersion, page: upload.page, files: upload.files,
      remove: upload.remove, ifMatch: upload.ifMatch, strict: upload.strict, ...upload.details,
    });
    thumbnails.wake();
    return json({ ...result, url: artifactUrl(id) });
  };

  const restore = (id: string, viewer: Viewer): Response => {
    const owner = ownerOf(db, id);
    if (owner === null) throw notFound();
    if (owner !== actingUser(viewer)) {
      // Someone who can see it is told why; anyone else must not learn it exists.
      requireLevel(db, viewer, id, "owner");
    }
    restoreArtifact(db, id, { publicAppOrigin: cfg.publicAppOrigin, by: actor(viewer) });
    reindexArtifact(db, cfg, id);
    return json({ restored: true });
  };

  const putTags = async (req: Request, id: string, viewer: Viewer): Promise<Response> => {
    requireLevel(db, viewer, id, ACTION_LEVELS["files.write"]);
    const { tags } = await readFields(req, ["tags"], 'send {"tags": ["..."]}');
    const saved = setArtifactTags(db, id, tags);
    return json({ artifactId: id, tags: saved });
  };

  const diffRoute = (url: URL, id: string, viewer: Viewer): Response => {
    requireLevel(db, viewer, id, "view");
    const fromN = integerParam(url.searchParams.get("from"), "from");
    const toN = integerParam(url.searchParams.get("to"), "to");
    if (fromN === undefined || toN === undefined) throw badRequest("from and to version numbers are required");
    const fromV = getVersion(db, id, fromN);
    const toV = getVersion(db, id, toN);
    if (!fromV || !toV) throw notFound();
    return json(diffVersions(cfg, fromV, toV));
  };

  const putGrants = async (req: Request, id: string, viewer: Viewer): Promise<Response> => {
    requireLevel(db, viewer, id, ACTION_LEVELS["people.add"]);
    const body = await readJson(req);
    const grants = (body as { grants?: unknown } | null)?.grants;
    if (!Array.isArray(grants) || !grants.every((g) => typeof g === "object" && g !== null)) {
      throw badRequest("send {\"grants\": [{\"principal\": ..., \"level\": ...}]}");
    }
    setGrants(db, id, grants as Grant[], personExists(db, cfg.auth));
    return json({ grants: listGrants(db, id) });
  };

  // The page bridge, relayed by the viewer shell. Both ask for an existing version: the shell names the

  const viewToken = (url: URL, id: string, viewer: Viewer): Response => {
    requireLevel(db, viewer, id, "view");
    const requested = integerParam(url.searchParams.get("v"), "v");
    const version = getVersion(db, id, requested);
    if (!version) throw notFound();
    const epoch = accessEpoch(db, id);
    const { token, expiresAt } = issueViewToken(cfg, { artifactId: id, version: version.n, user: actingUser(viewer), epoch });
    return json({ src: `${cfg.publicContentOrigin}${PAGE_PREFIX}${token}/${INDEX_FILE}`, version: version.n, expiresAt, epoch });
  };

  // The stream is for the version the view shows (`v`, else the current one); it filters db events with the rules in force.

  const events = (req: Request, url: URL, id: string, viewer: Viewer): Response => {
    const level = requireLevel(db, viewer, id, "view");
    const version = getVersion(db, id, integerParam(url.searchParams.get("v"), "v"));
    if (!version) throw notFound();
    return eventStream(db, cfg, { artifactId: id, viewer, level, v: version.n }, req.signal);
  };

  const exportRoute = async (req: Request, url: URL, id: string, viewer: Viewer): Promise<Response> => {
    requireLevel(db, viewer, id, "view");
    const format = url.searchParams.get("format");
    if (!FORMATS.includes(format as Format)) throw badRequest(`format must be one of ${FORMATS.join(", ")}`);
    const paper = url.searchParams.get("paper") ?? "letter";
    if (!PAPERS.includes(paper as Paper)) throw badRequest(`paper must be one of ${PAPERS.join(", ")}`);
    const current = getArtifact(db, id)!.currentVersion;
    const out = await exportArtifact(db, cfg, {
      id, version: integerParam(url.searchParams.get("v"), "v") ?? current, viewer,
      format: format as Format, paper: paper as Paper, signal: req.signal,
    });
    return new Response(out.file, {
      headers: {
        "Content-Type": out.contentType,
        "Content-Disposition": `attachment; filename="${out.filename}"`,
        "Cache-Control": "no-store",
      },
    });
  };

  // A raw file is untrusted content served from the app origin: it is only ever a download, never
  // something a browser renders or runs as the app.
  const file = (req: Request, url: URL, id: string, rawPath: string, viewer: Viewer): Response => {
    requireLevel(db, viewer, id, "view");
    const version = getVersion(db, id, integerParam(url.searchParams.get("v"), "v"));
    let path: string;
    try {
      path = decodeURIComponent(rawPath);
    } catch {
      throw notFound();
    }
    if (!version || !Object.hasOwn(version.manifest, path)) throw notFound();
    const entry = version.manifest[path]!;
    if (!hasBlob(cfg.dataDir, entry.sha)) throw notFound();
    const res = serveBlob(req, blobPath(cfg.dataDir, entry.sha), entry.type);
    res.headers.set("Content-Disposition", "attachment");
    res.headers.set("X-Content-Type-Options", "nosniff");
    res.headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
    res.headers.set("Cache-Control", "private, no-cache");
    return res;
  };

  // Folio's own picture of a version, so the URL (which names the version) never changes what it serves.
  const thumbnailRoute = (id: string, n: number, viewer: Viewer): Response => {
    requireLevel(db, viewer, id, "view");
    const thumb = thumbOf(db, id, n);
    if (thumb === null || !hasBlob(cfg.dataDir, thumb.sha)) throw notFound();
    return new Response(Bun.file(blobPath(cfg.dataDir, thumb.sha)), {
      headers: {
        "Content-Type": "image/webp",
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    });
  };


  const route = async (req: Request, server: AddressSource): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname;
    checkSameSite(req, cfg);
    if (path === "/healthz") return byMethod(req, { GET: () => json({ ok: true }) });
    if (path.startsWith("/ui/")) {
      const name = path.slice("/ui/".length);
      return byMethod(req, {
        GET: async () => {
          const res = await ui.file(name);
          if (!res) throw notFound();
          return res;
        },
      });
    }
    // The pages are the same for every artifact id: the shell asks the API, so whether an id exists
    // is never told here.
    if (path === "/people") requireBuiltin();
    const page = path === "/" || /^\/c\/[^/]+$/.test(path) ? ui.gallery
      : /^\/a\/[^/]+$/.test(path) ? ui.viewer
      : path === "/account" ? ui.account
      : path === "/models" ? ui.models
      : path === "/people" ? ui.people
      : path === "/webhooks" ? ui.webhooks
      : null;
    if (page) {
      return byMethod(req, {
        GET: () => {
          if (resolveViewer(req.headers, cfg, db)) return page();
          if (!builtin) return ui.unauthorized();
          return new Response(null, {
            status: 303, headers: { Location: `/signin?next=${encodeURIComponent(path + url.search)}`, "Cache-Control": "no-store" },
          });
        },
      });
    }
    // The sign-in routes exist only in builtin mode; behind a gateway, it does the signing in.
    if (path === "/signin" || path === "/api/signin" || path === "/api/signout") {
      if (!builtin) throw notFound();
      if (path === "/signin") return byMethod(req, { GET: () => ui.signin(safeNext(url.searchParams.get("next"), cfg)) });
      return byMethod(req, path === "/api/signin" ? { POST: () => signin(req, server) } : { POST: () => signout(req) });
    }
    // The welcome routes exist only in builtin mode, and need no sign-in: the link is the credential.
    if (path === WELCOME_PATH || path === "/api/welcome" || path === "/api/welcome/check") {
      if (!builtin) throw notFound();
      if (path === WELCOME_PATH) return byMethod(req, { GET: () => ui.welcome() });
      return byMethod(req, path === "/api/welcome" ? { POST: () => welcome(req, server) } : { POST: () => welcomeCheck(req) });
    }
    if (!path.startsWith("/api/")) throw notFound();

    const viewer = resolveViewer(req.headers, cfg, db);
    if (!viewer) throw new HttpError(401, "unauthorized", "sign in, or send a valid Bearer token");
    // Only the gateway vouches for a name and an email, and the groups it put them in. In builtin mode
    // they come from the accounts, and these headers mean nothing.
    if (viewer.kind === "user" && !builtin) recordPerson(db, viewer.name, req.headers.get("remote-name"), req.headers.get("remote-email"), viewer.groups);

    if (path === "/api/account" || path.startsWith("/api/account/")) return account(req, server, path.slice("/api/account".length), viewer);
    if (path === "/api/people" || path.startsWith("/api/people/")) return people(req, path.slice("/api/people".length), viewer);
    if (path === "/api/updates" || path.startsWith("/api/updates/")) return updates(req, server, path.slice("/api/updates".length), viewer);
    if (path === "/api/models" || path.startsWith("/api/models/")) return models(req, path.slice("/api/models".length), viewer);
    if (path === "/api/webhooks" || path.startsWith("/api/webhooks/")) return webhooks(req, url, path.slice("/api/webhooks".length), viewer);
    if (path === "/api/collections" || path.startsWith("/api/collections/")) return collectionsRoute(req, url, path.slice("/api/collections".length), viewer);
    if (path === "/api/comments/waiting") return byMethod(req, { GET: () => waiting(viewer) });
    if (path === "/api/artifacts") {
      return byMethod(req, { GET: () => list(url, viewer), POST: () => create(req, viewer) });
    }
    if (path === "/api/default-scope") return byMethod(req, { GET: () => json({ scope: defaultScope(db, viewer) }) });
    if (path === "/api/artifacts/import") return byMethod(req, { POST: () => importZip(req, viewer) });
    if (path === "/api/artifacts/video") return byMethod(req, { POST: () => createVideoArtifactRoute(req, viewer) });
    if (path === "/api/artifacts/typed") return byMethod(req, { POST: () => createTypedArtifactRoute(req, viewer) });
    const m = /^\/api\/artifacts\/([^/]+)(?:\/(.*))?$/.exec(path);
    if (!m) throw notFound();
    const id = m[1]!;
    const rest = m[2];
    if (rest === undefined) {
      return byMethod(req, {
        GET: () => show(url, id, viewer),
        DELETE: () => {
          requireLevel(db, viewer, id, "owner");
          trashArtifact(db, id, { publicAppOrigin: cfg.publicAppOrigin, by: actor(viewer) });
          return json({ trashed: true });
        },
      });
    }
    if (rest === "comments" || rest.startsWith("comments/")) return comments(req, url, id, rest.slice("comments".length), viewer);
    if (rest.startsWith("files/")) {
      const filePath = rest.slice("files/".length);
      return byMethod(req, { GET: () => file(req, url, id, filePath, viewer) });
    }
    const thumbVersion = /^thumbnail\/([1-9]\d{0,8})$/.exec(rest)?.[1];
    if (thumbVersion !== undefined) {
      return byMethod(req, { GET: () => thumbnailRoute(id, Number(thumbVersion), viewer) });
    }
    const assetId = /^assets\/([0-9a-f]{32})$/.exec(rest)?.[1];
    if (assetId !== undefined) {
      return byMethod(req, {
        DELETE: () => deleteAssetRoute(id, assetId, viewer),
      });
    }
    const uploadId = /^uploads\/([0-9a-f]{32})$/.exec(rest)?.[1];
    if (uploadId !== undefined) {
      return byMethod(req, {
        HEAD: () => uploadStatusRoute(req, id, uploadId, viewer),
        GET: () => uploadStatusRoute(req, id, uploadId, viewer),
        PUT: () => putUploadChunkRoute(req, url, id, uploadId, viewer, server),
        DELETE: () => deleteUploadRoute(id, uploadId, viewer),
      });
    }
    const permCap = /^permissions\/([a-z0-9_-]{1,32})$/.exec(rest)?.[1];
    if (permCap !== undefined) {
      return byMethod(req, { PUT: () => setPermissionRoute(req, id, permCap, viewer) });
    }
    switch (rest) {
      case "versions":
        return byMethod(req, { POST: () => publish(req, id, viewer) });
      case "restore":
        return byMethod(req, { POST: () => restore(id, viewer) });
      case "grants":
        return byMethod(req, { PUT: () => putGrants(req, id, viewer) });
      case "collection":
        return byMethod(req, { PUT: () => putArtifactCollection(req, id, viewer) });
      case "tags":
        return byMethod(req, { PUT: () => putTags(req, id, viewer) });
      case "diff":
        return byMethod(req, { GET: () => diffRoute(url, id, viewer) });
      case "permissions":
        return byMethod(req, { GET: () => listPermissionsRoute(url, id, viewer) });
      case "sample":
        return byMethod(req, { POST: () => sampleRoute(req, url, id, viewer, server) });
      case "tts":
        return byMethod(req, { POST: () => ttsRoute(req, url, id, viewer, server) });
      case "dictation":
        return byMethod(req, { POST: () => dictationRoute(req, url, id, viewer, server) });
      case "pin":
        return byMethod(req, {
          POST: () => {
            requireLevel(db, viewer, id, "view");
            pin(db, actingUser(viewer), id);
            return json({ pinned: true });
          },
          DELETE: () => {
            requireLevel(db, viewer, id, "view");
            unpin(db, actingUser(viewer), id);
            return json({ pinned: false });
          },
        });
      case "assets":
        return byMethod(req, {
          GET: () => listAssetsRoute(id, viewer),
          POST: () => uploadAssetRoute(req, id, viewer, server),
        });
      case "uploads":
        return byMethod(req, {
          POST: () => startUploadRoute(req, id, viewer),
        });
      case "downloads/check":
        return byMethod(req, { POST: () => downloadCheck(req, url, id, viewer) });
      case "export":
        return byMethod(req, { GET: () => exportRoute(req, url, id, viewer) });
      case "runtime":
        return byMethod(req, { GET: () => runtimeInit(url, id, viewer), POST: () => runtimeCall(req, id, viewer, server) });
      case "view-token":
        return byMethod(req, { POST: () => viewToken(url, id, viewer) });
      case "events":
        return byMethod(req, { GET: () => events(req, url, id, viewer) });
      case "room":
        return byMethod(req, { GET: () => roomRoute(req, url, id, viewer, server) });
      default:
        throw notFound();
    }
  };

  return async (req, server) => {
    try {
      return await route(req, server);
    } catch (err) {
      return toResponse(err);
    }
  };
}
