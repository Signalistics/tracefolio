// HTTP routes: collections.
import { GRANT_LEVELS, collectionLevelFor, listCollectionGrants, setCollectionGrants, type Grant } from "../../domain/access";
import { personExists } from "../../domain/accounts";
import {
  createCollection, deleteCollection, describeCollection, getCollection, listCollections, setArtifactCollection, updateCollection, type CollectionSummary,
} from "../../domain/collections";
import { SCOPES, type Scope } from "../../domain/scopes";
import { actor, type Viewer } from "../../domain/identity";
import { isObject } from "../../domain/values";
import { HttpError } from "../errors";
import { badRequest, byMethod, json, notFound, readFields, readJson, requireLevel, type AppContext } from "../helpers";

export function createCollectionsRoutes(ctx: AppContext) {
  const { db, cfg, builtin, throttle, artifactUrl, collectionUrl, restartForUpdate, thumbnails, transcoder } = ctx;
  const collectionJson = (c: CollectionSummary) => ({
    id: c.id,
    owner: c.owner,
    title: c.title,
    description: c.description,
    parentId: c.parentId,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    url: collectionUrl(c.id),
    level: c.level,
    canManage: c.canManage,
    canAdd: c.canAdd,
    artifactCount: c.artifactCount,
    childCount: c.childCount,
    shared: c.shared,
    breadcrumbs: c.breadcrumbs,
    thumbnails: c.previewThumbs.map((t) => `/api/artifacts/${t.artifactId}/thumbnail/${t.version}`),
  });



  const collectionsRoute = (req: Request, url: URL, rest: string, viewer: Viewer): Promise<Response> | Response => {
    if (rest === "") {
      return byMethod(req, {
        GET: () => {
          const scope = url.searchParams.get("scope") ?? "mine";
          if (!(SCOPES as readonly string[]).includes(scope)) throw badRequest(`scope must be one of ${SCOPES.join(", ")}`);
          const addableOnly = url.searchParams.get("addable") === "1" || url.searchParams.get("addable") === "true";
          const parentParam = url.searchParams.get("parent");
          const parentId = parentParam === null ? undefined : parentParam === "root" || parentParam === "" ? null : parentParam;
          const items = listCollections(db, viewer, {
            scope: scope as Scope,
            q: url.searchParams.get("q") ?? undefined,
            addableOnly,
            parentId,
          });
          return json({ collections: items.map(collectionJson), thumbnails: thumbnails.available() });
        },
        POST: async () => {
          const usage = 'send {"title": "...", "description"?: "...", "parentId"?: "<id>" | null}';
          const { title, description, parentId } = await readFields(req, ["title", "description", "parentId"], usage);
          const created = createCollection(db, viewer, { title, description, parentId });
          const summary = describeCollection(db, viewer, created.id)!;
          return json({ collection: collectionJson(summary) }, 201);
        },
      });
    }
    const [, id, sub] = /^\/([^/]+)(?:\/([a-z]+))?$/.exec(rest) ?? [];
    if (id === undefined) throw notFound();
    if (sub === undefined) {
      return byMethod(req, {
        GET: () => {
          const summary = describeCollection(db, viewer, id);
          if (!summary) throw notFound();
          return json({
            collection: collectionJson(summary),
            ...(summary.level === "owner" ? { grants: listCollectionGrants(db, id), grantLevels: GRANT_LEVELS } : {}),
          });
        },
        PATCH: async () => {
          const usage = 'send {"title"?: "...", "description"?: "..." | null, "parentId"?: "<id>" | null}';
          const { title, description, parentId } = await readFields(req, ["title", "description", "parentId"], usage);
          updateCollection(db, viewer, id, { title, description, parentId });
          const summary = describeCollection(db, viewer, id)!;
          return json({ collection: collectionJson(summary) });
        },
        DELETE: () => {
          const { unfiled } = deleteCollection(db, viewer, id);
          return json({ deleted: true, unfiled });
        },
      });
    }
    if (sub === "grants") {
      return byMethod(req, {
        PUT: async () => {
          const level = collectionLevelFor(db, viewer, id);
          if (level === null) throw notFound();
          if (level !== "owner") throw new HttpError(403, "not_owner", "only the collection owner can change who it is shared with");
          const body = await readJson(req);
          const grants = (body as { grants?: unknown } | null)?.grants;
          if (!Array.isArray(grants) || !grants.every((g) => typeof g === "object" && g !== null)) {
            throw badRequest('send {"grants": [{"principal": ..., "level": ...}]}');
          }
          setCollectionGrants(db, id, grants as Grant[], personExists(db, cfg.auth));
          return json({ grants: listCollectionGrants(db, id) });
        },
      });
    }
    throw notFound();
  };

  const putArtifactCollection = async (req: Request, id: string, viewer: Viewer): Promise<Response> => {
    const usage = 'send {"collectionId": "<id>" | null}';
    const { collectionId } = await readFields(req, ["collectionId"], usage);
    if (collectionId !== null && (typeof collectionId !== "string" || collectionId.trim() === "")) {
      throw badRequest(usage);
    }
    const result = setArtifactCollection(db, viewer, id, collectionId);
    return json({ artifactId: id, collection: result.collection });
  };


  return { collectionJson, collectionsRoute, putArtifactCollection };
}
