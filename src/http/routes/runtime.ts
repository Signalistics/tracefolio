// HTTP routes: runtime.
import { dispatch, initFor, parseCall, serveList } from "../../bridge/dispatch";
import { actingUser, atLeast, levelFor } from "../../domain/access";
import { requirePerson } from "../../domain/accounts";
import { accessEpoch, getArtifact, getVersion } from "../../domain/artifacts";
import { declares } from "../../domain/capabilities";
import { DICTATION_LIMITS, assertDictationAllowed, runDictation, withDictationSlot } from "../../domain/dictation";
import { actor, isBearerRequest, type Viewer } from "../../domain/identity";
import { baseType } from "../../domain/mediatype";
import { listConsentPermissions, setConsent } from "../../domain/permissions";
import { SampleError, prepareSample } from "../../domain/sample";
import { INDEX_FILE, PAGE_PREFIX } from "../../domain/paths";
import type { RoomPeerMeta } from "../../domain/room/hub";
import { issueViewToken } from "../../domain/viewtoken";
import { runTts } from "../../domain/tts";
import { isObject } from "../../domain/values";
import { HttpError } from "../errors";
import {
  SIGNIN_JSON_BYTES, badRequest, clientAddress, integerParam, json, notFound, openedElsewhere, readBoundedRequestBody,
  readFields, readJson, requireLevel, type AddressSource, type AppContext,
} from "../helpers";

export function createRuntimeRoutes(ctx: AppContext) {
  const { db, cfg, builtin, throttle, artifactUrl, collectionUrl, restartForUpdate, thumbnails, transcoder } = ctx;
  // one it loaded in the frame.
  const runtimeVersion = (id: string, v: number | undefined): number => {
    if (v === undefined) throw badRequest("v is required");
    if (!getVersion(db, id, v)) throw notFound();
    return v;
  };

  const runtimeInit = (url: URL, id: string, viewer: Viewer): Response => {
    requireLevel(db, viewer, id, "view");
    const v = runtimeVersion(id, integerParam(url.searchParams.get("v"), "v"));
    return json(initFor(db, viewer, id, v, { exported: false }));
  };

  const runtimeCall = async (req: Request, id: string, viewer: Viewer, server?: AddressSource): Promise<Response> => {
    requireLevel(db, viewer, id, "view");
    const body = await readJson(req);
    const rawV = (body as { v?: unknown } | null)?.v;
    const v = runtimeVersion(id, typeof rawV === "number" && Number.isSafeInteger(rawV) && rawV > 0 ? rawV : undefined);
    const call = parseCall(body);
    if (call.cap === "mcp") server?.timeout?.(req, 0);
    const value = await dispatch(db, cfg, viewer, id, v, call, { readOnly: false, signal: req.signal });
    return json({ value });
  };

  const listPermissionsRoute = (url: URL, id: string, viewer: Viewer): Response => {
    requirePerson(viewer);
    requireLevel(db, viewer, id, "view");
    const requested = integerParam(url.searchParams.get("v"), "v");
    const ver = getVersion(db, id, requested);
    if (!ver) throw notFound();
    const serve = serveList(db, viewer, id, ver.n);
    return json({ permissions: listConsentPermissions(db, viewer, id, serve, cfg, ver.n) });
  };

  const setPermissionRoute = async (req: Request, id: string, cap: string, viewer: Viewer): Promise<Response> => {
    requirePerson(viewer);
    requireLevel(db, viewer, id, "view");
    const { state } = await readFields(req, ["state"], 'send {"state": "granted" | "denied" | "prompt"}');
    return json(setConsent(db, actingUser(viewer), id, cap, state));
  };

  const sampleRoute = async (req: Request, url: URL, id: string, viewer: Viewer, server?: AddressSource): Promise<Response> => {
    requirePerson(viewer);
    requireLevel(db, viewer, id, "view");
    const requested = integerParam(url.searchParams.get("v"), "v");
    const ver = getVersion(db, id, requested);
    if (!ver) throw notFound();
    const body = await readJson(req);
    const prepared = prepareSample(db, cfg, viewer, id, ver.n, body);
    try {
      server?.timeout?.(req, 0);
      if (!prepared.stream) {
        return json(await prepared.run({ signal: req.signal }));
      }
      const enc = new TextEncoder();
      const sseLine = (event: string, data: unknown) => enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      const abort = new AbortController();
      const signal = AbortSignal.any([req.signal, abort.signal]);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false;
          const send = (event: string, data: unknown) => {
            if (closed) return;
            try {
              controller.enqueue(sseLine(event, data));
            } catch {
              closed = true;
              abort.abort();
            }
          };
          const close = () => {
            if (closed) return;
            closed = true;
            try {
              controller.close();
            } catch {
              // already closed
            }
          };
          void prepared
            .run({
              signal,
              onDelta: (whole, delta) => send("delta", { delta, text: whole }),
            })
            .then(
              (result) => {
                send("done", result);
                close();
              },
              (err) => {
                const payload =
                  err instanceof SampleError
                    ? { code: err.code, message: err.message }
                    : { code: "upstream_error", message: "internal error" };
                if (!(err instanceof SampleError)) console.error("sample stream:", err);
                send("error", payload);
                close();
              },
            );
        },
        cancel() {
          abort.abort();
        },
      });
      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Accel-Buffering": "no",
        },
      });
    } catch (err) {
      prepared.release();
      throw err;
    }
  };

  const ttsRoute = async (req: Request, url: URL, id: string, viewer: Viewer, server?: AddressSource): Promise<Response> => {
    requirePerson(viewer);
    requireLevel(db, viewer, id, "view");
    const requested = integerParam(url.searchParams.get("v"), "v");
    const ver = getVersion(db, id, requested);
    if (!ver) throw notFound();
    const body = await readJson(req, SIGNIN_JSON_BYTES);
    server?.timeout?.(req, 0);
    const audio = await runTts(db, cfg, viewer, id, ver.n, body, { signal: req.signal });
    return new Response(new Uint8Array(audio.bytes), {
      status: 200,
      headers: {
        "Content-Type": audio.contentType,
        "X-Folio-Voice": audio.voice,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      },
    });
  };



  const dictationRoute = async (req: Request, url: URL, id: string, viewer: Viewer, server?: AddressSource): Promise<Response> => {
    requirePerson(viewer);
    requireLevel(db, viewer, id, "view");
    const requested = integerParam(url.searchParams.get("v"), "v");
    const ver = getVersion(db, id, requested);
    if (!ver) throw notFound();
    assertDictationAllowed(db, cfg, viewer, id, ver.n);

    const ct = req.headers.get("content-type") ?? "";
    if (!ct.toLowerCase().startsWith("multipart/form-data")) {
      throw badRequest("send multipart/form-data with a file part", "invalid_argument");
    }
    const viewerName = actingUser(viewer);
    return withDictationSlot(viewerName, async () => {
      const maxBytes = DICTATION_LIMITS.maxAudioBytes + DICTATION_LIMITS.multipartOverheadBytes;
      const raw = await readBoundedRequestBody(req, maxBytes);
      let form: FormData;
      try {
        form = await new Response(raw, { headers: { "content-type": ct } }).formData();
      } catch {
        throw badRequest("the multipart body could not be read", "invalid_argument");
      }

      let filePart: Blob | null = null;
      let explicitContentType: string | undefined;
      let language: string | undefined;
      let prompt: string | undefined;
      const seen = new Set<string>();
      for (const [field, value] of form.entries() as IterableIterator<[string, string | Blob]>) {
        if (seen.has(field)) throw badRequest(`${field} was sent twice`, "invalid_argument");
        seen.add(field);
        if (field === "file") {
          if (typeof value === "string") throw badRequest("file must be an uploaded audio blob", "invalid_argument");
          filePart = value;
        } else if (field === "content_type") {
          if (typeof value !== "string") throw badRequest("content_type must be a string", "invalid_argument");
          explicitContentType = value;
        } else if (field === "language") {
          if (typeof value !== "string") throw badRequest("language must be a string", "invalid_argument");
          language = value;
        } else if (field === "prompt") {
          if (typeof value !== "string") throw badRequest("prompt must be a string", "invalid_argument");
          prompt = value;
        } else {
          throw badRequest(`unknown dictation field ${JSON.stringify(field)}`, "invalid_argument");
        }
      }
      if (filePart === null) {
        throw badRequest("file is required", "invalid_argument");
      }
      const audio = new Uint8Array(await filePart.arrayBuffer());
      const contentType = explicitContentType && explicitContentType.trim() !== "" ? explicitContentType : filePart.type;
      server?.timeout?.(req, 0);
      const result = await runDictation(
        db, cfg, viewer, id, ver.n,
        { audio, contentType, language, prompt },
        { signal: req.signal, slotAcquired: true },
      );
      return json(result);
    });
  };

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
  const roomRoute = (req: Request, url: URL, id: string, viewer: Viewer, server?: AddressSource): Response => {
    // WebSocket upgrades are GET requests, so checkSameSite skipped them; enforce same-origin here
    // to stop cross-site WebSocket hijacking (CSWSH).
    const site = req.headers.get("sec-fetch-site");
    const origin = req.headers.get("origin");
    if ((site !== null && site !== "same-origin") || origin === null || origin !== cfg.publicAppOrigin) {
      const message = openedElsewhere(req, origin) ? `open TraceFolio at ${cfg.publicAppOrigin}` : "this request did not come from the TraceFolio app";
      throw new HttpError(403, "cross_site", message);
    }
    if (viewer.kind !== "user") {
      throw new HttpError(403, "needs_person", "only a signed-in person may connect to a room");
    }
    const level = requireLevel(db, viewer, id, "view");
    const v = integerParam(url.searchParams.get("v"), "v");
    const ver = getVersion(db, id, v);
    if (!ver) throw notFound();
    const current = getVersion(db, id, undefined);
    if (!declares(ver.capabilities, "room") || !declares(current?.capabilities ?? null, "room")) {
      throw new HttpError(403, "not_granted", "room is not declared on this artifact");
    }
    const meta: RoomPeerMeta = {
      artifactId: id,
      version: ver.n,
      viewer,
      level,
      reconnectToken: url.searchParams.get("token"),
    };
    if (server?.upgrade?.(req, { data: meta })) return undefined as unknown as Response;
    throw new HttpError(426, "upgrade_required", "use WebSocket to connect to a room");
  };


  return { runtimeInit, runtimeCall, listPermissionsRoute, setPermissionRoute, sampleRoute, ttsRoute, dictationRoute, roomRoute };
}
