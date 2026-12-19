// HTTP routes: models.
import { actingUser } from "../../domain/access";
import { isAdmin, requirePerson } from "../../domain/accounts";
import { dictationSettingsView, setDefaultDictationChoice, setDictationChoice, testDictation, type DictationChoiceInput } from "../../domain/dictation";
import type { Viewer } from "../../domain/identity";
import { refreshModels, saveThenDiscover, testRole } from "../../domain/models/ask";
import {
  addInstanceProvider, addPersonalKey, removePersonalKey, removeProvider, setPersonalModels, updateInstanceProvider,
} from "../../domain/models/providers";
import { LEVELS as MODEL_LEVELS, setChoice, setDefaultChoice, type ModelChoice, type RoleName, type Slot } from "../../domain/models/roles";
import { defaultsShown, modelsView, rolesShown } from "../../domain/models/view";
import { setDefaultTtsChoice, setTtsChoice, testTts, ttsSettingsView, type TtsChoiceInput } from "../../domain/tts";
import { HttpError } from "../errors";
import {
  SIGNIN_JSON_BYTES, badRequest, byMethod, fieldsOf, json, noContent, notFound, readFields, readJson, type AppContext,
} from "../helpers";

export function createModelsRoutes(ctx: AppContext) {
  const { db, cfg, builtin, throttle, artifactUrl, collectionUrl, restartForUpdate, thumbnails, transcoder } = ctx;

  // A choice of provider, model and level, or null to clear the role.
  const readChoice = async (req: Request): Promise<ModelChoice | null> => {
    const usage = `send {"providerId": "...", "model": "...", "level": ${[...MODEL_LEVELS.map((l) => `"${l}"`), "null"].join(" | ")}}, or null to clear`;
    const body = await readJson(req, SIGNIN_JSON_BYTES);
    if (body === null) return null;
    const { providerId, model, level } = fieldsOf(body, ["providerId", "model", "level"], usage);
    return { providerId, model, level: level ?? null } as ModelChoice; // the domain checks each part
  };

  const saveKey = async (req: Request, name: string): Promise<Response> => {
    const usage = 'send {"catalogId": "...", "key": "...", "manualModels"?: ["..."]}: the address and API style come from the catalog';
    const { catalogId, key, manualModels } = await readFields(req, ["catalogId", "key", "manualModels"], usage);
    if (typeof catalogId !== "string" || typeof key !== "string") throw badRequest(usage);
    const save = () => addPersonalKey(db, cfg, name, catalogId, key, manualModels as string[] | undefined); // the domain checks the list
    return json(await saveThenDiscover(db, cfg, save, fetch, req.signal));
  };

  // A key's typed models only: the key itself and its address are never sent again here.
  const changeKeyModels = async (req: Request, name: string, id: string): Promise<Response> => {
    const { manualModels } = await readFields(req, ["manualModels"], 'send {"manualModels": ["..."]}');
    return json({ provider: setPersonalModels(db, name, id, manualModels as string[]) });
  };

  const addProvider = async (req: Request): Promise<Response> => {
    const usage = 'send {"name": "...", "baseUrl": "...", "api": "...", "key"?: "...", "manualModels"?: ["..."]}';
    const { name, baseUrl, api, key, manualModels } = await readFields(req, ["name", "baseUrl", "api", "key", "manualModels"], usage);
    const input = { name, baseUrl, api, key, manualModels } as Parameters<typeof addInstanceProvider>[2];
    return json(await saveThenDiscover(db, cfg, () => addInstanceProvider(db, cfg, input), fetch, req.signal), 201);
  };

  // A key of "" removes the provider's key; a field left out stays as it is.
  const changeProvider = async (req: Request, id: string): Promise<Response> => {
    const usage = 'send any of {"name", "baseUrl", "api", "key" ("" removes it), "manualModels"}';
    const { key, ...rest } = await readFields(req, ["name", "baseUrl", "api", "key", "manualModels"], usage);
    if (key !== undefined && typeof key !== "string") throw badRequest(usage);
    const patch = { ...rest, ...(key === undefined ? {} : { key: key === "" ? null : key }) } as Parameters<typeof updateInstanceProvider>[3];
    return json(await saveThenDiscover(db, cfg, () => updateInstanceProvider(db, cfg, id, patch), fetch, req.signal));
  };

  const readTtsChoice = async (req: Request): Promise<TtsChoiceInput | null> => {
    const usage = 'send {"providerId": "...", "model": "...", "voices"?: {"warm"?: "...", "clear"?: "...", "bright"?: "...", "deep"?: "..."}} or {"providerId": null}';
    const { providerId, model, voices } = await readFields(req, ["providerId", "model", "voices"], usage);
    if (providerId === null) {
      if (model !== undefined || voices !== undefined) throw badRequest("send only providerId: null to clear TTS");
      return null;
    }
    if (typeof providerId !== "string" || typeof model !== "string") throw badRequest(usage);
    return { providerId, model, ...(voices === undefined ? {} : { voices: voices as TtsChoiceInput["voices"] }) };
  };

  const readDictationChoice = async (req: Request): Promise<DictationChoiceInput | null> => {
    const usage = 'send {"providerId": "...", "model": "...", "language"?: "..."} or {"providerId": null}';
    const { providerId, model, language } = await readFields(req, ["providerId", "model", "language"], usage);
    if (providerId === null) {
      if (model !== undefined || language !== undefined) throw badRequest("send only providerId: null to clear dictation");
      return null;
    }
    if (typeof providerId !== "string" || typeof model !== "string") throw badRequest(usage);
    return { providerId, model, ...(language === undefined ? {} : { language: language as string }) };
  };

  const models = (req: Request, rest: string, viewer: Viewer): Promise<Response> | Response => {
    requirePerson(viewer);
    const name = actingUser(viewer);
    const admin = isAdmin(db, viewer, cfg);
    const needAdmin = () => {
      if (!admin) throw new HttpError(403, "not_admin", "only an admin can manage the instance's model providers and defaults");
    };
    if (rest === "") return byMethod(req, { GET: () => json(modelsView(db, name, admin)) });
    const [, kind, id, action] = /^\/([a-z]+)(?:\/([^/]+)(?:\/([a-z]+))?)?$/.exec(rest) ?? [];
    if (kind === "keys" && id === undefined) return byMethod(req, { POST: () => saveKey(req, name) });
    if (kind === "keys" && action === undefined) {
      return byMethod(req, {
        PATCH: () => changeKeyModels(req, name, id!),
        DELETE: () => {
          removePersonalKey(db, name, id!);
          return json({ removed: true });
        },
      });
    }
    if (kind === "providers" && id === undefined) {
      return byMethod(req, {
        POST: () => {
          needAdmin();
          return addProvider(req);
        },
      });
    }
    if (kind === "providers" && action === undefined) {
      return byMethod(req, {
        PATCH: () => {
          needAdmin();
          return changeProvider(req, id!);
        },
        DELETE: () => {
          needAdmin();
          removeProvider(db, id!);
          return json({ removed: true });
        },
      });
    }
    if (kind === "providers" && action === "refresh") {
      return byMethod(req, { POST: async () => json({ models: await refreshModels(db, cfg, name, admin, id!, fetch, req.signal) }) });
    }
    if (kind === "roles" && id !== undefined && action === undefined) {
      return byMethod(req, {
        PUT: async () => {
          setChoice(db, name, id as Slot, await readChoice(req));
          return json({ roles: rolesShown(db, name) });
        },
      });
    }
    if (kind === "defaults" && id !== undefined && action === undefined) {
      return byMethod(req, {
        PUT: async () => {
          needAdmin();
          setDefaultChoice(db, id as RoleName, await readChoice(req));
          return json({ defaults: defaultsShown(db) });
        },
      });
    }
    if (kind === "test" && id !== undefined && action === undefined) {
      return byMethod(req, { POST: async () => json(await testRole(db, cfg, name, id as Slot, fetch, req.signal)) });
    }
    if (kind === "tts" && id === undefined) {
      return byMethod(req, {
        PUT: async () => {
          setTtsChoice(db, name, await readTtsChoice(req));
          return json({ tts: ttsSettingsView(db, name, admin) });
        },
        DELETE: () => {
          setTtsChoice(db, name, null);
          return json({ tts: ttsSettingsView(db, name, admin) });
        },
      });
    }
    if (kind === "tts" && id === "default" && action === undefined) {
      return byMethod(req, {
        PUT: async () => {
          needAdmin();
          setDefaultTtsChoice(db, await readTtsChoice(req));
          return json({ tts: ttsSettingsView(db, name, admin) });
        },
        DELETE: () => {
          needAdmin();
          setDefaultTtsChoice(db, null);
          return json({ tts: ttsSettingsView(db, name, admin) });
        },
      });
    }
    if (kind === "tts" && id === "test" && action === undefined) {
      return byMethod(req, { POST: async () => json(await testTts(db, cfg, name, { signal: req.signal })) });
    }
    if (kind === "dictation" && id === undefined) {
      return byMethod(req, {
        PUT: async () => {
          setDictationChoice(db, name, await readDictationChoice(req));
          return json({ dictation: dictationSettingsView(db, name, admin) });
        },
        DELETE: () => {
          setDictationChoice(db, name, null);
          return json({ dictation: dictationSettingsView(db, name, admin) });
        },
      });
    }
    if (kind === "dictation" && id === "default" && action === undefined) {
      return byMethod(req, {
        PUT: async () => {
          needAdmin();
          setDefaultDictationChoice(db, await readDictationChoice(req));
          return json({ dictation: dictationSettingsView(db, name, admin) });
        },
        DELETE: () => {
          needAdmin();
          setDefaultDictationChoice(db, null);
          return json({ dictation: dictationSettingsView(db, name, admin) });
        },
      });
    }
    if (kind === "dictation" && id === "test" && action === undefined) {
      return byMethod(req, { POST: async () => json(await testDictation(db, cfg, name, { signal: req.signal })) });
    }
    throw notFound();
  };

  // ---- webhooks: admin-only Standard Webhooks configuration and delivery log ----

  return { models };
}
