// The `motion` namespace (runtime/types/motion.d.ts).
import type { Bridge, CallError } from "../bridge";
import { ABORTED, REVOKED, checkPlainObject, extractOptions } from "./video-sensor";

const MOTION_KEYS = ["rateHz"] as const;

type WatchInternal = {
  onReading: (r: FolioMotionReading) => void;
  finish: (error?: CallError) => void;
  stop: (reason?: CallError | null) => void;
};

export function motion({ call, onPush, onRevoked }: Bridge): FolioMotion {
  let nextId = 0;
  let revoked = false;
  const watches = new Map<string, WatchInternal>();

  onPush("motion:reading", (raw) => {
    const data = raw as { watchId?: unknown; reading?: unknown } | null;
    if (!data || typeof data.watchId !== "string" || !data.reading) return;
    watches.get(data.watchId)?.onReading(data.reading as FolioMotionReading);
  });

  onPush("motion:done", (raw) => {
    const data = raw as { watchId?: unknown; ok?: unknown; error?: unknown } | null;
    if (!data || typeof data.watchId !== "string") return;
    if (data.ok === true) {
      watches.get(data.watchId)?.finish(undefined);
    } else {
      const err = (data.error && typeof data.error === "object"
        ? data.error
        : { code: "upstream_error", message: "motion watch ended unexpectedly" }) as CallError;
      watches.get(data.watchId)?.finish(err);
    }
  });

  const stopAll = (reason: CallError | null = null) => {
    for (const w of [...watches.values()]) w.stop(reason);
    watches.clear();
    if (!revoked) void call("motion", "stop", []).catch(() => {});
  };

  onRevoked(() => {
    revoked = true;
    stopAll(REVOKED);
  });

  async function watch(
    cb: (reading: FolioMotionReading) => void,
    options?: FolioMotionWatchOptions,
  ): Promise<FolioSensorWatch> {
    if (typeof cb !== "function") {
      throw { code: "invalid_argument", message: "motion.watch requires a callback function" } satisfies CallError;
    }
    let onErrorCb: ((err: FolioCallError) => void) | undefined;
    let cleanOptions: Record<string, unknown> | undefined;
    if (options !== undefined) {
      const obj = checkPlainObject(options, "motion watch options");
      const { onError, ...rest } = obj;
      if (onError !== undefined && typeof onError !== "function") {
        throw { code: "invalid_argument", message: "onError must be a function" } satisfies CallError;
      }
      onErrorCb = onError as ((err: FolioCallError) => void) | undefined;
      cleanOptions = rest;
    }
    const { payload, signal } = extractOptions(cleanOptions, MOTION_KEYS, "motion watch options");
    if (revoked) throw REVOKED;
    if (signal?.aborted) throw ABORTED;

    const watchId = `mw${++nextId}`;
    let active = true;
    let settled = false;
    let started = false;
    let abortedBeforeStart = false;
    let preStartReason: CallError | null = null;

    const cleanup = () => {
      watches.delete(watchId);
      signal?.removeEventListener("abort", onAbort);
    };

    const emitErr = (err: CallError) => {
      if (!onErrorCb) return;
      try {
        onErrorCb(err);
      } catch {
        // ignore listener errors
      }
    };

    const finish = (err?: CallError) => {
      if (settled) return;
      settled = true;
      active = false;
      cleanup();
      if (err) emitErr(err);
    };

    const stop = (reason: CallError | null = null) => {
      if (!started) {
        abortedBeforeStart = true;
        if (preStartReason === null) preStartReason = reason ?? ABORTED;
        cleanup();
        void call("motion", "stop", [watchId]).catch(() => {});
        return;
      }
      if (settled) return;
      settled = true;
      active = false;
      cleanup();
      void call("motion", "stop", [watchId]).catch(() => {});
      if (reason) emitErr(reason);
    };

    const onAbort = () => stop(ABORTED);

    watches.set(watchId, {
      onReading(reading) {
        if (!active || settled) return;
        try {
          cb(reading);
        } catch {
          // ignore listener errors
        }
      },
      finish,
      stop,
    });
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      await call("motion", "watch", [watchId, payload]);
    } catch (err) {
      cleanup();
      if (revoked) throw REVOKED;
      if (abortedBeforeStart) throw preStartReason ?? ABORTED;
      throw err;
    }

    if (revoked || abortedBeforeStart || signal?.aborted) {
      cleanup();
      void call("motion", "stop", [watchId]).catch(() => {});
      throw revoked ? REVOKED : (preStartReason ?? ABORTED);
    }
    started = true;

    return Object.freeze({
      get active() {
        return active;
      },
      stop() {
        stop(null);
      },
    });
  }

  return { watch, stop: () => stopAll(null) };
}
