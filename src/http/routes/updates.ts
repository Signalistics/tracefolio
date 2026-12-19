// HTTP routes: updates.
import { actingUser } from "../../domain/access";
import { isAdmin, requirePerson } from "../../domain/accounts";
import type { Viewer } from "../../domain/identity";
import { applyUpdate } from "../../domain/selfupdate";
import { checkNow, dismiss, installDir, setChecksEnabled, updateStatus } from "../../domain/updates";
import { HttpError } from "../errors";
import { badRequest, byMethod, json, notFound, readFields, type AddressSource, type AppContext } from "../helpers";

export function createUpdatesRoutes(ctx: AppContext) {
  const { db, cfg, builtin, throttle, artifactUrl, collectionUrl, restartForUpdate, thumbnails, transcoder } = ctx;

  const dismissUpdate = async (req: Request, name: string): Promise<Response> => {
    const usage = 'send {"version": "X.Y.Z"}';
    const { version } = await readFields(req, ["version"], usage);
    if (typeof version !== "string") throw badRequest(usage);
    dismiss(db, name, version);
    return json(updateStatus(db, name));
  };

  const updateSettings = async (req: Request, name: string): Promise<Response> => {
    const usage = 'send {"checksEnabled": true | false}';
    const { checksEnabled } = await readFields(req, ["checksEnabled"], usage);
    if (typeof checksEnabled !== "boolean") throw badRequest(usage);
    setChecksEnabled(db, checksEnabled);
    return json(updateStatus(db, name));
  };

  // Installs the latest release, named so an admin installs only the version they saw.
  const applyLatest = async (req: Request, server: AddressSource): Promise<Response> => {
    const usage = 'send {"version": "X.Y.Z"}, the latest version';
    const { version } = await readFields(req, ["version"], usage);
    if (typeof version !== "string") throw badRequest(usage);
    server.timeout?.(req, 0); // an install may run longer than the idle timeout (bun install alone has 300 s)
    return json(await applyUpdate(db, cfg, { dir: installDir(), version, bun: process.execPath, restart: restartForUpdate }));
  };

  // Every answer but an install's is the state as this admin sees it (whether they dismissed the latest version).
  const updates = (req: Request, server: AddressSource, rest: string, viewer: Viewer): Promise<Response> | Response => {
    requirePerson(viewer);
    if (!isAdmin(db, viewer, cfg)) throw new HttpError(403, "not_admin", "only an admin can manage updates");
    const name = actingUser(viewer);
    if (rest === "") return byMethod(req, { GET: () => json(updateStatus(db, name)) });
    if (rest === "/check") {
      return byMethod(req, {
        POST: async () => {
          await checkNow(db, cfg);
          return json(updateStatus(db, name));
        },
      });
    }
    if (rest === "/apply") return byMethod(req, { POST: () => applyLatest(req, server) });
    if (rest === "/dismiss") return byMethod(req, { POST: () => dismissUpdate(req, name) });
    if (rest === "/settings") return byMethod(req, { PUT: () => updateSettings(req, name) });
    throw notFound();
  };

  // ---- models: each person's providers, keys and model roles; an admin's instance providers and defaults ----

  return { updates };
}
