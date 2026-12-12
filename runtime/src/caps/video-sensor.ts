// Shared runtime helper for video-frame sensor namespaces (`camera` and `screen`).
import type { Bridge, CallError } from "../bridge";

export const ABORTED: CallError = { code: "aborted", message: "the request was cancelled" };
export const REVOKED: CallError = { code: "revoked", message: "this view's access was withdrawn" };

export function checkPlainObject(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw { code: "invalid_argument", message: `${label} must be a plain object` } satisfies CallError;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw { code: "invalid_argument", message: `${label} must be a plain object` } satisfies CallError;
  }
  return value as Record<string, unknown>;
}

export function extractOptions(
  options: unknown,
  allowed: readonly string[],
  label: string,
): { payload: Record<string, unknown>; signal?: AbortSignal } {
  if (options === undefined) return { payload: {} };
  const obj = checkPlainObject(options, label);
  const { signal, ...rest } = obj;
  for (const key of Object.keys(rest)) {
    if (!allowed.includes(key)) {
      throw { code: "invalid_argument", message: `unknown ${label} option ${JSON.stringify(key)}` } satisfies CallError;
    }
  }
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw { code: "invalid_argument", message: "signal must be an AbortSignal" } satisfies CallError;
  }
  return { payload: rest, signal };
}

type StreamInternal<F> = {
  streamId: string;
  emitFrame: (frame: F) => void;
  finish: (outcome: { ok: true } | { ok: false; error: CallError }) => void;
  stop: (reason?: CallError | null) => void;
};

export function createVideoSensor<F, SingleOpts, StreamOpts, StreamHandle>(
  { call, onPush, onRevoked }: Bridge,
  cap: "camera" | "screen",
  singleMethod: "photo" | "capture",
  singleAllowed: readonly string[],
  streamAllowed: readonly string[],
) {
  let nextId = 0;
  let revoked = false;
  const streams = new Map<string, StreamInternal<F>>();
  const activeAborts = new Set<() => void>();

  onPush(`${cap}:frame`, (raw) => {
    const data = raw as { streamId?: unknown; frame?: unknown } | null;
    if (!data || typeof data.streamId !== "string" || !data.frame) return;
    streams.get(data.streamId)?.emitFrame(data.frame as F);
  });

  onPush(`${cap}:done`, (raw) => {
    const data = raw as { streamId?: unknown; ok?: unknown; error?: unknown } | null;
    if (!data || typeof data.streamId !== "string") return;
    const s = streams.get(data.streamId);
    if (!s) return;
    if (data.ok === true) {
      s.finish({ ok: true });
    } else {
      const err = (data.error && typeof data.error === "object"
        ? data.error
        : { code: "upstream_error", message: `${cap} stream failed` }) as CallError;
      s.finish({ ok: false, error: err });
    }
  });

  const stopAll = (reason: CallError | null = null) => {
    for (const abortFn of [...activeAborts]) abortFn();
    activeAborts.clear();
    for (const s of [...streams.values()]) s.stop(reason);
    streams.clear();
    if (!revoked) void call(cap, "stop", []).catch(() => {});
  };

  onRevoked(() => {
    revoked = true;
    stopAll(REVOKED);
  });

  async function single(options?: SingleOpts): Promise<F> {
    const { payload, signal } = extractOptions(options, singleAllowed, `${cap} options`);
    if (revoked) throw REVOKED;
    if (signal?.aborted) throw ABORTED;

    const callId = `${cap[0]}p${++nextId}`;
    let abortedLocally = false;
    const onAbort = () => {
      abortedLocally = true;
      void call(cap, "abort", [callId]).catch(() => {});
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    activeAborts.add(onAbort);

    try {
      const result = (await call(cap, singleMethod, [callId, payload])) as F;
      if (revoked) throw REVOKED;
      if (abortedLocally || signal?.aborted) throw ABORTED;
      return result;
    } catch (err) {
      if (revoked) throw REVOKED;
      if (abortedLocally) throw ABORTED;
      throw err;
    } finally {
      activeAborts.delete(onAbort);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async function stream(options?: StreamOpts): Promise<StreamHandle> {
    const { payload, signal } = extractOptions(options, streamAllowed, `${cap} stream options`);
    if (revoked) throw REVOKED;
    if (signal?.aborted) throw ABORTED;

    const streamId = `${cap[0]}s${++nextId}`;
    let active = true;
    let settled = false;
    let started = false;
    let abortedBeforeStart = false;
    let preStartReason: CallError | null = null;
    const listeners = new Set<(frame: F) => void>();

    let resolveDone!: () => void;
    let rejectDone!: (err: CallError) => void;
    const done = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });

    const cleanup = () => {
      streams.delete(streamId);
      signal?.removeEventListener("abort", onAbort);
    };

    const finish = (outcome: { ok: true } | { ok: false; error: CallError }) => {
      if (settled) return;
      settled = true;
      active = false;
      cleanup();
      if (outcome.ok) resolveDone();
      else rejectDone(outcome.error);
    };

    const stop = (reason: CallError | null = null) => {
      if (!started) {
        abortedBeforeStart = true;
        if (preStartReason === null) preStartReason = reason ?? ABORTED;
        cleanup();
        void call(cap, "stop", [streamId]).catch(() => {});
        return;
      }
      if (settled) return;
      settled = true;
      active = false;
      cleanup();
      void call(cap, "stop", [streamId]).catch(() => {});
      if (reason) rejectDone(reason);
      else resolveDone();
    };

    const onAbort = () => stop(ABORTED);

    const internal: StreamInternal<F> = {
      streamId,
      emitFrame(frame) {
        if (settled || !active) return;
        for (const cb of [...listeners]) {
          try {
            cb(frame);
          } catch {
            // listener errors must not disrupt stream delivery
          }
        }
      },
      finish,
      stop,
    };

    streams.set(streamId, internal);
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      await call(cap, "stream", [streamId, payload]);
    } catch (err) {
      cleanup();
      done.catch(() => {});
      if (revoked) throw REVOKED;
      if (abortedBeforeStart) throw preStartReason ?? ABORTED;
      throw err;
    }

    if (revoked || abortedBeforeStart || signal?.aborted) {
      cleanup();
      done.catch(() => {});
      void call(cap, "stop", [streamId]).catch(() => {});
      throw revoked ? REVOKED : (preStartReason ?? ABORTED);
    }
    started = true;

    const handle = {
      get active() {
        return active;
      },
      done,
      onFrame(cb: (frame: F) => void) {
        if (typeof cb !== "function") {
          throw { code: "invalid_argument", message: "onFrame requires a function" } satisfies CallError;
        }
        listeners.add(cb);
        return () => {
          listeners.delete(cb);
        };
      },
      stop() {
        stop(null);
      },
    };
    return Object.freeze(handle) as unknown as StreamHandle;
  }

  return { single, stream, stop: () => stopAll(null) };
}
