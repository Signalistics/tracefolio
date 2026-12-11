// The `tts` namespace (runtime/types/tts.d.ts). Relays synthesis calls to the viewer shell
// (src/ui/bridge.js -> POST /api/artifacts/:id/tts), returning structured-cloned audio Blobs, and
// provides `speak()` / `stop()` playback helpers with automatic object URL cleanup.
import type { Bridge, CallError } from "../bridge";

const ABORTED: CallError = { code: "aborted", message: "the request was cancelled" };
const REVOKED: CallError = { code: "revoked", message: "this view's access was withdrawn" };
const VOICES = Object.freeze(["warm", "clear", "bright", "deep"] as const);

function parseOptions(text: unknown, options: unknown): { payload: Record<string, unknown>; signal?: AbortSignal } {
  if (typeof text !== "string" || text.trim() === "") {
    throw { code: "invalid_argument", message: "text must be a non-empty string" } satisfies CallError;
  }
  if (options === undefined) return { payload: { text } };
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw { code: "invalid_argument", message: "tts options must be an object" } satisfies CallError;
  }
  const { signal, ...rest } = options as FolioTtsOptions & Record<string, unknown>;
  if (Object.hasOwn(rest, "text")) {
    throw { code: "invalid_argument", message: 'unknown tts option "text"' } satisfies CallError;
  }
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw { code: "invalid_argument", message: "signal must be an AbortSignal" } satisfies CallError;
  }
  return { payload: { ...rest, text }, signal };
}

export function tts({ call, onRevoked }: Bridge): FolioTts {
  let nextId = 0;
  let revoked = false;
  const activeStops = new Set<(reason?: "stop" | "revoked") => void>();

  const stopAll = (reason: "stop" | "revoked" = "stop") => {
    for (const fn of [...activeStops]) {
      try {
        fn(reason);
      } catch {
        // ignore cleanup errors
      }
    }
    activeStops.clear();
  };

  onRevoked(() => {
    revoked = true;
    stopAll("revoked");
  });

  async function synthesizeParsed(payload: Record<string, unknown>, signal?: AbortSignal): Promise<FolioTtsAudio> {
    if (revoked) throw REVOKED;
    if (signal?.aborted) throw ABORTED;

    const callId = `t${++nextId}`;
    let abortedLocally = false;
    const onAbort = () => {
      abortedLocally = true;
      void call("tts", "abort", [callId]).catch(() => {});
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      return (await call("tts", "synthesize", [callId, payload])) as FolioTtsAudio;
    } catch (err) {
      if (abortedLocally) throw ABORTED;
      throw err;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  function synthesize(text: string, options?: FolioTtsOptions): Promise<FolioTtsAudio> {
    const { payload, signal } = parseOptions(text, options);
    return synthesizeParsed(payload, signal);
  }

  async function speak(text: string, options?: FolioTtsOptions): Promise<FolioTtsPlayback> {
    const { payload, signal } = parseOptions(text, options);
    const audioResult = await synthesizeParsed(payload, signal);
    if (revoked) throw REVOKED;
    if (signal?.aborted) throw ABORTED;

    const url = URL.createObjectURL(audioResult.blob);
    let el: HTMLAudioElement;
    try {
      el = new Audio(url);
    } catch (err) {
      URL.revokeObjectURL(url);
      throw { code: "unavailable", message: err instanceof Error ? err.message : "audio playback failed" } satisfies CallError;
    }

    let settled = false;
    let stopReason: "end" | "stop" | "aborted" | "revoked" | null = null;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const cleanup = (reason: "end" | "stop" | "aborted" | "revoked" = "end") => {
      if (settled) return;
      settled = true;
      stopReason = reason;
      activeStops.delete(stopHandler);
      signal?.removeEventListener("abort", onAbort);
      el.removeEventListener("ended", onEnded);
      el.removeEventListener("error", onError);
      try {
        el.pause();
        el.src = "";
      } catch {
        // ignore media element teardown errors
      }
      URL.revokeObjectURL(url);
      resolveDone();
    };

    const onEnded = () => cleanup("end");
    const onError = () => cleanup("end");
    const onAbort = () => cleanup("aborted");
    const stopHandler = (reason: "stop" | "revoked" = "stop") => cleanup(reason);
    const stop = () => cleanup("stop");

    activeStops.add(stopHandler);
    el.addEventListener("ended", onEnded, { once: true });
    el.addEventListener("error", onError, { once: true });
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      await el.play();
    } catch (err) {
      const why = stopReason;
      cleanup(why ?? "end");
      if (why === "revoked" || revoked) throw REVOKED;
      if (why === "aborted" || signal?.aborted) throw ABORTED;
      if (why === "stop") return Object.freeze({ done, stop });
      throw { code: "unavailable", message: err instanceof Error ? err.message : "audio playback failed" } satisfies CallError;
    }

    return Object.freeze({ done, stop });
  }

  return {
    synthesize,
    speak,
    stop: () => stopAll("stop"),
    voices: () => Promise.resolve(VOICES),
  };
}
