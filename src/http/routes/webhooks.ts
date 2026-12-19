// HTTP routes: webhooks.
import { actingUser } from "../../domain/access";
import { isAdmin, requirePerson } from "../../domain/accounts";
import type { Viewer } from "../../domain/identity";
import {
  createWebhook, deleteWebhook, listDeliveries, listWebhooks, rotateWebhookSecret, sendTestWebhook, updateWebhook,
} from "../../domain/webhooks";
import { HttpError } from "../errors";
import { byMethod, integerParam, json, notFound, readFields, type AppContext } from "../helpers";

export function createWebhooksRoutes(ctx: AppContext) {
  const { db, cfg, builtin, throttle, artifactUrl, collectionUrl, restartForUpdate, thumbnails, transcoder } = ctx;

  const webhooks = (req: Request, url: URL, rest: string, viewer: Viewer): Promise<Response> | Response => {
    requirePerson(viewer);
    if (!isAdmin(db, viewer, cfg)) {
      throw new HttpError(403, "not_admin", "only an admin can manage webhooks");
    }
    const name = actingUser(viewer);
    if (rest === "") {
      return byMethod(req, {
        GET: () => json(listWebhooks(db, cfg)),
        POST: async () => {
          const usage = 'send {"name": "...", "url": "https://...", "events": ["..."], "enabled"?: true}';
          const { name: hookName, url: hookUrl, events, enabled } = await readFields(req, ["name", "url", "events", "enabled"], usage);
          return json(createWebhook(db, cfg, { name: hookName, url: hookUrl, events, enabled }, name), 201);
        },
      });
    }
    const [, id, action] = /^\/([^/]+)(?:\/([a-z]+))?$/.exec(rest) ?? [];
    if (id === undefined) throw notFound();
    if (action === undefined) {
      return byMethod(req, {
        PATCH: async () => {
          const usage = 'send any of {"name", "url", "events", "enabled"}';
          const fields = await readFields(req, ["name", "url", "events", "enabled"], usage);
          return json({ webhook: updateWebhook(db, cfg, id, fields) });
        },
        DELETE: () => {
          deleteWebhook(db, id);
          return json({ deleted: true });
        },
      });
    }
    if (action === "rotate") return byMethod(req, { POST: () => json(rotateWebhookSecret(db, cfg, id)) });
    if (action === "test") return byMethod(req, { POST: () => json({ delivery: sendTestWebhook(db, cfg, id, name) }, 202) });
    if (action === "deliveries") {
      return byMethod(req, {
        GET: () => json({ deliveries: listDeliveries(db, id, integerParam(url.searchParams.get("limit"), "limit") ?? 50) }),
      });
    }
    throw notFound();
  };

  // ---- comments: an artifact's threads (`ref` is a thread's id or number), and those waiting for an agent ----

  // The domain finds the viewer's level on every call and answers not_found below comment, so no
  // level is asked here: a second check could only answer differently. A malformed body (not an
  // object, an unknown field) is refused with 400 before any lookup, for everyone alike, so that
  // refusal tells nothing about the artifact. `then: "model"` sends the comment to the person's model

  return { webhooks };
}
