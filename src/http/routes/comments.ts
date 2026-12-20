// HTTP routes: comments.
import { actingUser, atLeast, levelFor } from "../../domain/access";
import {
  changeThread, listThreads, readThread, removeComment, removeThread, reply, startThread, waitingThreads,
} from "../../domain/comments";
import { askAgain, revertEdit, sendToModel, stopAnswer } from "../../domain/comments/answers";
import { reindexArtifact } from "../../domain/search";
import type { Viewer } from "../../domain/identity";
import { HttpError } from "../errors";
import { badRequest, byMethod, integerParam, json, notFound, readFields, requireLevel, type AppContext } from "../helpers";

export function createCommentsRoutes(ctx: AppContext) {
  const { db, cfg, builtin, throttle, artifactUrl, collectionUrl, restartForUpdate, thumbnails, transcoder } = ctx;
  // (domain/comments/answers.ts); the answer arrives in the thread after the response.
  const comments = (req: Request, url: URL, id: string, rest: string, viewer: Viewer): Promise<Response> | Response => {
    const modelHooks = { onPublished: () => thumbnails.wake() };
    if (rest === "") {
      return byMethod(req, {
        // The domain checks `show`, after the viewer's level, so an outsider's bad value is still a 404.
        GET: () => json({ threads: listThreads(db, viewer, id, url.searchParams.get("show") ?? "open") }),
        POST: async () => {
          const usage = 'send {"text": "...", "anchor"?: {...}, "version": n, "then"?: "agent" | "model" | "edit"}';
          const { text, anchor, version, then } = await readFields(req, ["text", "anchor", "version", "then"], usage);
          const thread = then === "model" || then === "edit"
            ? sendToModel(db, cfg, viewer, id, { text, anchor, version, mode: then === "edit" ? "edit" : "answer" }, modelHooks)
            : startThread(db, viewer, id, { text, anchor, version, then }, cfg.publicAppOrigin);
          reindexArtifact(db, cfg, id);
          return json({ thread }, 201);
        },
      });
    }
    const [, answerRef, answerId, action] = /^\/([^/]+)\/answers\/([^/]+)\/(stop|retry|revert)$/.exec(rest) ?? [];
    if (answerRef !== undefined && answerId !== undefined) {
      return byMethod(req, {
        POST: async () => {
          if (action === "stop") return json({ thread: stopAnswer(db, viewer, id, answerRef, answerId) });
          if (action === "revert") return json(await revertEdit(db, cfg, viewer, id, answerRef, answerId, modelHooks));
          const { version } = await readFields(req, ["version"], 'send {"version": n}');
          return json({ thread: askAgain(db, cfg, viewer, id, answerRef, answerId, version, modelHooks) });
        },
      });
    }
    const [, ref, commentId] = /^\/([^/]+)(?:\/replies(?:\/([^/]+))?)?$/.exec(rest) ?? [];
    if (ref === undefined) throw notFound();
    if (rest === `/${ref}`) {
      return byMethod(req, {
        GET: () => json({ thread: readThread(db, viewer, id, ref) }),
        PATCH: async () => {
          const { resolved, waiting } = await readFields(req, ["resolved", "waiting"], 'send {"resolved"?: true | false, "waiting"?: true | false}');
          return json({ thread: changeThread(db, viewer, id, ref, { resolved, waiting }, cfg.publicAppOrigin) });
        },
        DELETE: () => {
          removeThread(db, viewer, id, ref);
          return json({ deleted: true });
        },
      });
    }
    if (commentId === undefined) {
      return byMethod(req, {
        POST: async () => {
          const usage = 'send {"text": "...", "then"?: "agent"}, or {"text": "...", "then": "model" | "edit", "version": n}';
          const { text, then, version } = await readFields(req, ["text", "then", "version"], usage);
          const toModel = then === "model" || then === "edit";
          if (!toModel && version !== undefined) throw badRequest(`version goes only with "then": "model" or "edit"; ${usage}`);
          const thread = toModel
            ? sendToModel(db, cfg, viewer, id, { thread: ref, text, version, mode: then === "edit" ? "edit" : "answer" }, modelHooks)
            : reply(db, viewer, id, ref, { text, then }, cfg.publicAppOrigin);
          reindexArtifact(db, cfg, id);
          return json({ thread }, 201);
        },
      });
    }
    return byMethod(req, { DELETE: () => json({ thread: removeComment(db, viewer, id, ref, commentId) }) });
  };

  const waiting = (viewer: Viewer): Response =>
    json({
      items: waitingThreads(db, viewer).map(({ artifact, thread }) => ({ artifact: { ...artifact, url: artifactUrl(artifact.id) }, thread })),
    });

  // The open count where the domain gave one (the viewer may read comments there), no key otherwise.
  const openCommentsOf = (counts: Map<string, number>, id: string): { openComments?: number } =>
    counts.has(id) ? { openComments: counts.get(id)! } : {};

  // ---- collections: shareable folders of artifacts ----

  return { comments, waiting, openCommentsOf };
}
