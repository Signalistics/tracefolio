// The `sample` namespace (runtime/types/sample.d.ts). Relays completion and streaming calls to the
// viewer shell (src/ui/bridge.js -> POST /api/artifacts/:id/sample), strips non-cloneable AbortSignal
// before crossing the port, and forwards incremental SSE deltas delivered via `sample:chunk` pushes.
import type { Bridge, CallError } from "../bridge";

const ABORTED: CallError = { code: "aborted", message: "the request was cancelled" };

function normalize(input: FolioSampleRequest | string): { payload: Record<string, unknown>; signal?: AbortSignal } {
  if (typeof input === "string") return { payload: { prompt: input } };
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw { code: "invalid_argument", message: "sample expects a prompt string or request object" } satisfies CallError;
  }
  const { signal, ...rest } = input;
  if (Object.hasOwn(rest, "stream")) {
    throw { code: "invalid_argument", message: "use sample.stream() for streaming instead of setting stream" } satisfies CallError;
  }
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw { code: "invalid_argument", message: "signal must be an AbortSignal" } satisfies CallError;
  }
  return { payload: rest, signal };
}

export function sample({ call, onPush }: Bridge): FolioSample {
  let nextId = 0;
  const listeners = new Map<string, (chunk: FolioSampleChunk) => void>();

  onPush("sample:chunk", (raw) => {
    if (raw === null || typeof raw !== "object") return;
    const msg = raw as { callId?: unknown; delta?: unknown; text?: unknown };
    if (typeof msg.callId !== "string" || typeof msg.delta !== "string" || typeof msg.text !== "string") return;
    const fn = listeners.get(msg.callId);
    if (!fn) return;
    try {
      fn({ delta: msg.delta, text: msg.text });
    } catch (err) {
      reportError(err);
    }
  });

  async function invoke(
    method: "complete" | "stream",
    input: FolioSampleRequest | string,
    onChunk?: (chunk: FolioSampleChunk) => void,
  ): Promise<FolioSampleResult> {
    if (onChunk !== undefined && typeof onChunk !== "function") {
      throw { code: "invalid_argument", message: "onChunk must be a function" } satisfies CallError;
    }
    const { payload, signal } = normalize(input);
    if (signal?.aborted) throw ABORTED;

    const callId = `s${++nextId}`;
    if (method === "stream" && onChunk) listeners.set(callId, onChunk);

    let abortedLocally = false;
    const onAbort = () => {
      abortedLocally = true;
      listeners.delete(callId);
      void call("sample", "abort", [callId]).catch(() => {});
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      return (await call("sample", method, [callId, payload])) as FolioSampleResult;
    } catch (err) {
      if (abortedLocally) throw ABORTED;
      throw err;
    } finally {
      listeners.delete(callId);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  return {
    complete: (request) => invoke("complete", request),
    stream: (request, onChunk) => invoke("stream", request, onChunk),
  };
}
