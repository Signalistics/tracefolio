// HTTP routes: assets.
import { serveList } from "../../bridge/dispatch";
import { ACTION_LEVELS, actingUser, atLeast, levelFor } from "../../domain/access";
import { createArtifact, getArtifact, getVersion, publishVersion, trashArtifact } from "../../domain/artifacts";
import {
  assetScopeFor, assetUrl, checkAssetContentType, checkAssetFilename, deleteAsset, filenameFromPage, listAssets, onlyUploader, uploadAsset, uploaderOf, type AssetRow, type AssetScope,
} from "../../domain/assets";
import { assertCanAddToCollection } from "../../domain/collections";
import { checkDownload } from "../../domain/downloads";
import { actor, type Viewer } from "../../domain/identity";
import { buildTypedArtifact } from "../../domain/types";
import { isTypedArtifactKind, TYPED_ARTIFACTS } from "../../domain/types/schemas";
import { baseType } from "../../domain/mediatype";
import { renderVideoReviewPage, renderVideoUploadingPage } from "../../domain/types/video";
import { appendUploadChunk, cancelUpload, getUpload, startUpload } from "../../domain/uploads";
import { isObject } from "../../domain/values";
import { HttpError } from "../errors";
import {
  MAX_JSON_BYTES, NON_NEG_INT, badRequest, clientAddress, fieldsOf, integerParam, json, noContent, nonNegIntParam, notFound,
  optionalString, readFields, readJson, requireLevel, type AddressSource, type AppContext,
} from "../helpers";

export function createAssetsRoutes(ctx: AppContext) {
  const { db, cfg, builtin, throttle, artifactUrl, collectionUrl, restartForUpdate, thumbnails, transcoder } = ctx;
  const assetJson = (a: AssetRow) => ({
    id: a.id,
    url: assetUrl(cfg, a.id),
    posterUrl: a.posterSha === null ? null : assetUrl(cfg, a.id, "poster"),
    originalUrl: a.originalSha === null ? null : assetUrl(cfg, a.id, "original"),
    contentType: a.contentType, size: a.size, filename: a.filename, playable: a.playable,
    durationSec: a.durationSec, vcodec: a.vcodec, acodec: a.acodec, width: a.width, height: a.height,
    fps: a.fps, transcodeStatus: a.transcodeStatus, transcodeError: a.transcodeError,
  });

  const transcodeHooks = transcoder ? { onTranscodeNeeded: (assetId: string) => transcoder.enqueue(assetId) } : undefined;

  // What the viewer may do with the artifact's assets now (the current version's declaration, never one a
  // request names): the domain's scope, or the refusal. A viewer who cannot open it is told it is not there.
  const assetScopeOf = (id: string, viewer: Viewer): AssetScope => {
    requireLevel(db, viewer, id, "view");
    const scope = assetScopeFor(db, viewer, id);
    if (scope === null) {
      throw new HttpError(403, "not_writer", `assets need ${ACTION_LEVELS["assets.write"]} access, or interact where the page declares upload: "interact"`);
    }
    return scope;
  };

  // The body goes straight from the socket to disk; the domain counts bytes and cuts off at the limit.
  const uploadAssetRoute = async (req: Request, id: string, viewer: Viewer, server?: AddressSource): Promise<Response> => {
    assetScopeOf(id, viewer);
    let filename: string;
    try {
      filename = decodeURIComponent(req.headers.get("x-filename") ?? "");
    } catch {
      throw badRequest("X-Filename must be percent-encoded UTF-8");
    }
    server?.timeout?.(req, 0);
    // The shell sends the name of a File the page made as it is; the CLI's names are held to the rule instead.
    const asset = await uploadAsset(db, cfg, id, uploaderOf(viewer), {
      stream: req.body ?? new Blob([]).stream(),
      contentType: req.headers.get("content-type") ?? "",
      filename: req.headers.get("x-filename-untrusted") === "1" ? filenameFromPage(filename) : filename,
    }, transcodeHooks);
    return json(assetJson(asset), 201);
  };

  // Creates a type: "video" artifact with a placeholder page and starts a resumable upload that
  // automatically publishes the Video Review player as v2 once the final chunk arrives.
  const createVideoArtifactRoute = async (req: Request, viewer: Viewer): Promise<Response> => {
    const usage = 'send {"filename": "...", "contentType": "video/...", "size": <bytes>, "title"?: "...", "description"?: "...", "collectionId"?: "..."}';
    const { title, description, filename, contentType, size, collectionId } = await readFields(
      req, ["title", "description", "filename", "contentType", "size", "collectionId"], usage,
    );
    if (
      typeof filename !== "string" || typeof contentType !== "string" || typeof size !== "number"
      || !optionalString(title) || !optionalString(description)
      || (collectionId !== undefined && collectionId !== null && typeof collectionId !== "string")
    ) {
      throw badRequest(usage);
    }
    const targetColId = typeof collectionId === "string" && collectionId.trim() !== "" ? collectionId : null;
    if (targetColId !== null) assertCanAddToCollection(db, viewer, targetColId);
    const cleanFilename = checkAssetFilename(filename);
    const cleanType = checkAssetContentType(contentType);
    if (!baseType(cleanType).startsWith("video/")) {
      throw new HttpError(400, "bad_content_type", `video review requires a video/* content type, got ${JSON.stringify(contentType)}`);
    }
    if (!Number.isInteger(size) || size <= 0) {
      throw badRequest("size must be a positive integer");
    }
    if (size > cfg.limits.videoBytes) {
      throw new HttpError(413, "asset_too_large", `a video asset is at most ${cfg.limits.videoBytes} bytes`);
    }
    if (cfg.limits.assetFiles < 1 || size > cfg.limits.assetBytes) {
      throw new HttpError(413, "quota_exceeded", `this artifact stores at most ${cfg.limits.assetFiles} assets and ${cfg.limits.assetBytes} bytes`);
    }
    const rawTitle = title && title.trim() !== "" ? title.trim() : cleanFilename.replace(/\.[^.]+$/, "") || cleanFilename;
    const derivedTitle = [...rawTitle].slice(0, 120).join("");
    const page = new TextEncoder().encode(renderVideoUploadingPage(derivedTitle, cleanFilename));
    const created = await createArtifact(db, cfg, {
      owner: actingUser(viewer),
      author: actor(viewer),
      type: "video",
      title: derivedTitle,
      description,
      collectionId: targetColId,
      page,
      files: [],
      label: "Uploading video",
    });
    let upload;
    try {
      upload = startUpload(db, cfg, created.id, uploaderOf(viewer), {
        filename: cleanFilename,
        contentType: cleanType,
        size,
        autoVideoPage: true,
      });
    } catch (err) {
      try {
        trashArtifact(db, created.id, { publicAppOrigin: cfg.publicAppOrigin, by: actor(viewer) });
      } catch {}
      throw err;
    }
    return json({ artifact: { id: created.id, version: created.version, url: artifactUrl(created.id) }, upload }, 201);
  };

  // Creates a built-in structured artifact (docs, slides, spreadsheet, dashboard) with its viewer + data file.
  const createTypedArtifactRoute = async (req: Request, viewer: Viewer): Promise<Response> => {
    const usage = `send {"type": "${TYPED_ARTIFACTS.join('" | "')}", "title": "...", "description"?: "...", "data"?: ..., "collectionId"?: "..."}`;
    const raw = await readJson(req, MAX_JSON_BYTES);
    const { type, title, description, data, collectionId } = fieldsOf(raw, ["type", "title", "description", "data", "collectionId"], usage);
    if (
      !isTypedArtifactKind(type) || typeof title !== "string" || title.trim() === "" || !optionalString(description)
      || (collectionId !== undefined && collectionId !== null && typeof collectionId !== "string")
    ) {
      throw badRequest(usage);
    }
    const targetColId = typeof collectionId === "string" && collectionId.trim() !== "" ? collectionId : null;
    if (targetColId !== null) assertCanAddToCollection(db, viewer, targetColId);
    const cleanTitle = [...title.trim()].slice(0, 120).join("");
    const built = buildTypedArtifact(type, cleanTitle, data);
    const created = await createArtifact(db, cfg, {
      owner: actingUser(viewer),
      author: actor(viewer),
      type: built.type,
      title: cleanTitle,
      description,
      collectionId: targetColId,
      page: built.page,
      files: built.files,
      capabilities: built.capabilities,
      label: `Created ${built.type}`,
    });
    thumbnails.wake();
    return json({ id: created.id, version: created.version, type: built.type, url: artifactUrl(created.id) }, 201);
  };

  const startUploadRoute = async (req: Request, id: string, viewer: Viewer): Promise<Response> => {
    assetScopeOf(id, viewer);
    const usage = 'send {"filename": "...", "contentType": "...", "size": <bytes>}';
    const { filename, contentType, size } = await readFields(req, ["filename", "contentType", "size"], usage);
    if (typeof filename !== "string" || typeof contentType !== "string" || typeof size !== "number") {
      throw badRequest(usage);
    }
    const session = startUpload(db, cfg, id, uploaderOf(viewer), { filename, contentType, size });
    return json({ upload: session }, 201);
  };

  const uploadStatusRoute = (req: Request, id: string, uploadId: string, viewer: Viewer): Response => {
    assetScopeOf(id, viewer);
    const session = getUpload(db, id, uploadId, uploaderOf(viewer));
    const headers = {
      "Upload-Offset": String(session.offset),
      "Upload-Length": String(session.size),
      "Cache-Control": "no-store",
    };
    if (req.method === "HEAD") return new Response(null, { status: 200, headers });
    return Response.json({ upload: session }, { status: 200, headers });
  };

  const putUploadChunkRoute = async (req: Request, url: URL, id: string, uploadId: string, viewer: Viewer, server?: AddressSource): Promise<Response> => {
    assetScopeOf(id, viewer);
    const offset = nonNegIntParam(url.searchParams.get("offset"), "offset");
    server?.timeout?.(req, 0);
    const result = await appendUploadChunk(db, cfg, id, uploadId, offset, req.body, {
      onlyBy: uploaderOf(viewer),
      hooks: transcodeHooks,
    });
    if (!result.done) {
      return Response.json({ done: false, upload: result.upload }, {
        status: 200,
        headers: {
          "Upload-Offset": String(result.upload.offset),
          "Upload-Length": String(result.upload.size),
          "Cache-Control": "no-store",
        },
      });
    }
    let version: number | undefined;
    if (result.autoVideoPage) {
      const artifact = getArtifact(db, id);
      if (artifact && artifact.deletedAt === null) {
        const page = new TextEncoder().encode(renderVideoReviewPage(cfg, artifact.title, result.asset));
        const published = await publishVersion(db, cfg, id, {
          author: actor(viewer),
          baseVersion: artifact.currentVersion,
          page,
          files: [],
          label: "Video ready",
        });
        version = published.version;
        thumbnails.wake();
      }
    }
    return json({
      done: true,
      asset: assetJson(result.asset),
      ...(version !== undefined ? { version } : {}),
    }, 201);
  };

  const deleteUploadRoute = (id: string, uploadId: string, viewer: Viewer): Response => {
    const scope = assetScopeOf(id, viewer);
    if (!cancelUpload(db, cfg, id, uploadId, onlyUploader(scope, viewer))) throw notFound();
    return json({ cancelled: true });
  };

  const listAssetsRoute = (id: string, viewer: Viewer): Response => {
    const scope = assetScopeOf(id, viewer);
    return json({ assets: listAssets(db, id, onlyUploader(scope, viewer)).map(assetJson) });
  };

  const deleteAssetRoute = (id: string, assetId: string, viewer: Viewer): Response => {
    const scope = assetScopeOf(id, viewer);
    if (!deleteAsset(db, id, assetId, onlyUploader(scope, viewer))) throw notFound();
    return json({ deleted: true });
  };

  // Whether a save of this name and size may be offered to the viewer: the shell asks before it shows
  // its dialog. The rules are the downloads domain's.
  const downloadCheck = async (req: Request, url: URL, id: string, viewer: Viewer): Promise<Response> => {
    requireLevel(db, viewer, id, "view");
    const version = getVersion(db, id, integerParam(url.searchParams.get("v"), "v"));
    if (!version) throw notFound();
    if (!serveList(db, viewer, id, version.n).includes("downloads")) throw badRequest("this version does not declare downloads", "not_granted");
    const body = await readJson(req);
    const { filename, size } = isObject(body) ? body : ({} as Record<string, unknown>);
    const checked = checkDownload(filename as string, size as number);
    if ("code" in checked) throw new HttpError(400, checked.code, checked.message);
    return json(checked);
  };


  return { uploadAssetRoute, createVideoArtifactRoute, createTypedArtifactRoute, startUploadRoute, uploadStatusRoute, putUploadChunkRoute, deleteUploadRoute, listAssetsRoute, deleteAssetRoute, downloadCheck };
}
