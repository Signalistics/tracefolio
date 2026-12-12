// The `dictation` namespace (runtime/types/dictation.d.ts). Relays live microphone sessions and
// direct audio Blob transcriptions to the viewer shell (src/ui/bridge.js -> POST /api/artifacts/:id/dictation).
import type { Bridge, CallError } from "../bridge";

const ABORTED: CallError = { code: "aborted", message: "dictation was cancelled" };
const REVOKED: CallError = { code: "revoked", message: "this view's access was withdrawn" };

function parseOptions(
  options: unknown,
  allowMaxDuration: boolean,
): { payload: Record<string, unknown>; signal?: AbortSignal } {
  if (options === undefined) return { payload: {} };
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw { code: "invalid_argument", message: "dictation options must be a plain object" } satisfies CallError;
  }
  const proto = Object.getPrototypeOf(options);
  if (proto !== Object.prototype && proto !== null) {
    throw { code: "invalid_argument", message: "dictation options must be a plain object" } satisfies CallError;
  }
  const { signal, ...rest } = options as FolioDictationOptions & Record<string, unknown>;
  const allowed = allowMaxDuration ? ["language", "prompt", "maxDurationMs"] : ["language", "prompt"];
  for (const key of Object.keys(rest)) {
    if (!allowed.includes(key)) {
      throw { code: "invalid_argument", message: `unknown dictation option ${JSON.stringify(key)}` } satisfies CallError;
    }
  }
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw { code: "invalid_argument", message: "signal must be an AbortSignal" } satisfies CallError;
  }
  return { payload: rest, signal };
}

type SessionInternal = {
  sessionId: string;
  setState: (next: FolioDictationState) => void;
  emitPartial: (text: string) => void;
  finish: (outcome: { ok: true; value: FolioDictationResult } | { ok: false; error: CallError }) => void;
  cancel: (reason?: CallError) => void;
};

export function dictation({ call, onPush, onRevoked }: Bridge): FolioDictation {
  let nextId = 0;
  let revoked = false;
  const sessions = new Map<string, SessionInternal>();

  onPush("dictation:state", (raw) => {
    const data = raw as { sessionId?: unknown; state?: unknown } | null;
    if (!data || typeof data.sessionId !== "string" || typeof data.state !== "string") return;
    const s = sessions.get(data.sessionId);
    if (!s) return;
    if (data.state === "recording" || data.state === "transcribing") {
      s.setState(data.state);
    }
  });

  onPush("dictation:partial", (raw) => {
    const data = raw as { sessionId?: unknown; text?: unknown } | null;
    if (!data || typeof data.sessionId !== "string" || typeof data.text !== "string") return;
    sessions.get(data.sessionId)?.emitPartial(data.text);
  });

  onPush("dictation:done", (raw) => {
    const data = raw as { sessionId?: unknown; ok?: unknown; value?: unknown; error?: unknown } | null;
    if (!data || typeof data.sessionId !== "string") return;
    const s = sessions.get(data.sessionId);
    if (!s) return;
    if (data.ok === true && data.value && typeof data.value === "object") {
      s.finish({ ok: true, value: data.value as FolioDictationResult });
    } else {
      const err = (data.error && typeof data.error === "object"
        ? data.error
        : { code: "upstream_error", message: "dictation failed" }) as CallError;
      s.finish({ ok: false, error: err });
    }
  });

  const cancelAll = (reason: CallError = ABORTED) => {
    for (const s of [...sessions.values()]) {
      s.cancel(reason);
    }
    sessions.clear();
  };

  onRevoked(() => {
    revoked = true;
    cancelAll(REVOKED);
  });

  async function start(options?: FolioDictationOptions): Promise<FolioDictationSession> {
    const { payload, signal } = parseOptions(options, true);
    if (revoked) throw REVOKED;
    if (signal?.aborted) throw ABORTED;

    const sessionId = `d${++nextId}`;
    let state: FolioDictationState = "recording";
    let settled = false;
    let stopSent = false;
    const stateListeners = new Set<(s: FolioDictationState) => void>();
    const partialListeners = new Set<(ev: FolioDictationPartial) => void>();

    let resolveDone!: (val: FolioDictationResult) => void;
    let rejectDone!: (err: CallError) => void;
    const done = new Promise<FolioDictationResult>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });

    const emitState = (next: FolioDictationState) => {
      if (state === next) return;
      state = next;
      for (const cb of [...stateListeners]) {
        try {
          cb(next);
        } catch {
          // listener errors must not disrupt session cleanup
        }
      }
    };

    const cleanupListeners = () => {
      sessions.delete(sessionId);
      signal?.removeEventListener("abort", onAbort);
    };

    const finish = (outcome: { ok: true; value: FolioDictationResult } | { ok: false; error: CallError }) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      if (outcome.ok) {
        emitState("done");
        resolveDone(outcome.value);
      } else {
        emitState(outcome.error.code === "aborted" ? "cancelled" : "error");
        rejectDone(outcome.error);
      }
    };

    let abortedBeforeStart = false;
    let preStartReason: CallError | null = null;
    let started = false;

    const cancel = (reason: CallError = ABORTED) => {
      if (!started) {
        abortedBeforeStart = true;
        if (preStartReason === null) preStartReason = reason;
        cleanupListeners();
        void call("dictation", "cancel", [sessionId]).catch(() => {});
        return;
      }
      if (settled) return;
      settled = true;
      cleanupListeners();
      emitState(reason.code === "aborted" ? "cancelled" : "error");
      void call("dictation", "cancel", [sessionId]).catch(() => {});
      rejectDone(reason);
    };

    const onAbort = () => cancel(ABORTED);

    const internal: SessionInternal = {
      sessionId,
      setState: (next) => {
        if (!settled) emitState(next);
      },
      emitPartial: (text) => {
        if (settled) return;
        const ev = Object.freeze({ text });
        for (const cb of [...partialListeners]) {
          try {
            cb(ev);
          } catch {
            // ignore listener errors
          }
        }
      },
      finish,
      cancel,
    };

    sessions.set(sessionId, internal);
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      await call("dictation", "start", [sessionId, payload]);
    } catch (err) {
      cleanupListeners();
      // Swallow unhandled rejection on unused internal `done` since `start()` itself rejects.
      done.catch(() => {});
      if (revoked) throw REVOKED;
      if (abortedBeforeStart) throw preStartReason ?? ABORTED;
      throw err;
    }

    if (revoked || abortedBeforeStart || signal?.aborted) {
      cleanupListeners();
      done.catch(() => {});
      void call("dictation", "cancel", [sessionId]).catch(() => {});
      throw revoked ? REVOKED : (preStartReason ?? ABORTED);
    }
    started = true;

    const sessionObj: FolioDictationSession = {
      get state() {
        return state;
      },
      done,
      stop() {
        if (!settled && !stopSent) {
          stopSent = true;
          void call("dictation", "stop", [sessionId]).catch((err) => {
            finish({ ok: false, error: err as CallError });
          });
        }
        return done;
      },
      cancel() {
        cancel(ABORTED);
      },
      onState(cb) {
        if (typeof cb !== "function") {
          throw { code: "invalid_argument", message: "onState requires a function" } satisfies CallError;
        }
        stateListeners.add(cb);
        return () => {
          stateListeners.delete(cb);
        };
      },
      onPartial(cb) {
        if (typeof cb !== "function") {
          throw { code: "invalid_argument", message: "onPartial requires a function" } satisfies CallError;
        }
        partialListeners.add(cb);
        return () => {
          partialListeners.delete(cb);
        };
      },
    };
    return Object.freeze(sessionObj);
  }

  async function transcribe(audio: Blob, options?: FolioTranscribeOptions): Promise<FolioDictationResult> {
    if (!(audio instanceof Blob)) {
      throw { code: "invalid_argument", message: "transcribe expects an audio Blob or File" } satisfies CallError;
    }
    if (audio.size === 0) {
      throw { code: "invalid_argument", message: "audio must be non-empty" } satisfies CallError;
    }
    const { payload, signal } = parseOptions(options, false);
    if (revoked) throw REVOKED;
    if (signal?.aborted) throw ABORTED;

    const callId = `dt${++nextId}`;
    let abortedLocally = false;
    const onAbort = () => {
      abortedLocally = true;
      void call("dictation", "abort", [callId]).catch(() => {});
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      return (await call("dictation", "transcribe", [callId, audio, payload], { blobs: true })) as FolioDictationResult;
    } catch (err) {
      if (abortedLocally) throw ABORTED;
      throw err;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  return {
    start,
    transcribe,
    stop: () => cancelAll(ABORTED),
  };
}
