// The `location` namespace (runtime/types/location.d.ts).
import type { Bridge, CallError } from "../bridge";
import { ABORTED, REVOKED, checkPlainObject, extractOptions } from "./video-sensor";

const LOC_KEYS = ["highAccuracy", "timeoutMs", "maximumAgeMs"] as const;

type WatchInternal = {
  onReading: (r: FolioLocationReading) => void;
  onError: (err: CallError) => void;
  finish: (error?: CallError) => void;
  stop: (reason?: CallError | null) => void;
};

export function location({ call, onPush, onRevoked }: Bridge): FolioLocation {
  let nextId = 0;
  let revoked = false;
  const watches = new Map<string, WatchInternal>();
  const activeAborts = new Set<() => void>();

  onPush("location:reading", (raw) => {
    const data = raw as { watchId?: unknown; reading?: unknown } | null;
    if (!data || typeof data.watchId !== "string" || !data.reading) return;
    watches.get(data.watchId)?.onReading(data.reading as FolioLocationReading);
  });

  onPush("location:error", (raw) => {
    const data = raw as { watchId?: unknown; error?: unknown } | null;
    if (!data || typeof data.watchId !== "string" || !data.error) return;
    watches.get(data.watchId)?.onError(data.error as CallError);
  });

  onPush("location:done", (raw) => {
    const data = raw as { watchId?: unknown; ok?: unknown; error?: unknown } | null;
    if (!data || typeof data.watchId !== "string") return;
    if (data.ok === true) {
      watches.get(data.watchId)?.finish(undefined);
    } else {
      const err = (data.error && typeof data.error === "object"
        ? data.error
        : { code: "upstream_error", message: "location watch ended unexpectedly" }) as CallError;
      watches.get(data.watchId)?.finish(err);
    }
  });

  const stopAll = (reason: CallError | null = null) => {
    for (const fn of [...activeAborts]) fn();
    activeAborts.clear();
    for (const w of [...watches.values()]) w.stop(reason);
    watches.clear();
    if (!revoked) void call("location", "stop", []).catch(() => {});
  };

  onRevoked(() => {
    revoked = true;
    stopAll(REVOKED);
  });

  async function current(options?: FolioLocationOptions): Promise<FolioLocationReading> {
    const { payload, signal } = extractOptions(options, LOC_KEYS, "location options");
    if (revoked) throw REVOKED;
    if (signal?.aborted) throw ABORTED;

    const callId = `lc${++nextId}`;
    let abortedLocally = false;
    const onAbort = () => {
      abortedLocally = true;
      void call("location", "abort", [callId]).catch(() => {});
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    activeAborts.add(onAbort);

    try {
      const result = (await call("location", "current", [callId, payload])) as FolioLocationReading;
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

  async function watch(
    cb: (reading: FolioLocationReading) => void,
    options?: FolioLocationWatchOptions,
  ): Promise<FolioSensorWatch> {
    if (typeof cb !== "function") {
      throw { code: "invalid_argument", message: "location.watch requires a callback function" } satisfies CallError;
    }
    let onErrorCb: ((err: FolioCallError) => void) | undefined;
    let cleanOptions: Record<string, unknown> | undefined;
    if (options !== undefined) {
      const obj = checkPlainObject(options, "location watch options");
      const { onError, ...rest } = obj;
      if (onError !== undefined && typeof onError !== "function") {
        throw { code: "invalid_argument", message: "onError must be a function" } satisfies CallError;
      }
      onErrorCb = onError as ((err: FolioCallError) => void) | undefined;
      cleanOptions = rest;
    }
    const { payload, signal } = extractOptions(cleanOptions, LOC_KEYS, "location watch options");
    if (revoked) throw REVOKED;
    if (signal?.aborted) throw ABORTED;

    const watchId = `lw${++nextId}`;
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
        void call("location", "stop", [watchId]).catch(() => {});
        return;
      }
      if (settled) return;
      settled = true;
      active = false;
      cleanup();
      void call("location", "stop", [watchId]).catch(() => {});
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
      onError(err) {
        if (!active || settled) return;
        emitErr(err);
      },
      finish,
      stop,
    });
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      await call("location", "watch", [watchId, payload]);
    } catch (err) {
      cleanup();
      if (revoked) throw REVOKED;
      if (abortedBeforeStart) throw preStartReason ?? ABORTED;
      throw err;
    }

    if (revoked || abortedBeforeStart || signal?.aborted) {
      cleanup();
      void call("location", "stop", [watchId]).catch(() => {});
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

  return { current, watch, stop: () => stopAll(null) };
}
