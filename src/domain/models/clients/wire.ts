// Domain rule: the HTTP exchange the three API clients share, and where a provider's failure is told
// apart from ours. One request (never following a redirect), its answer read as text, JSON or a model
// list, and ProviderFailure: what the network refusing, a non-2xx answer or an answer of the wrong shape
// becomes. Nothing else is turned into one, so a bug of ours still surfaces as itself. Nothing here knows
// an API style: each client owns what goes into a request and what it reads out of the answer. A
// ProviderFailure's message may hold whatever the provider sent, the key included; ask.ts redacts it
// before it goes anywhere. The message type lives here, beside the requests that carry it.
import { modelIdsAmong } from "../providers";
import type { Level } from "../roles";

export type AskImage = { mediaType: string; base64: string };
export type AskMessage = { role: "user" | "assistant" | "system"; text: string; images?: AskImage[] };

export type SendRequest = {
  baseUrl: string;
  key: string | null;
  model: string;
  level: Level | null;
  messages: AskMessage[];
  maxTokens?: number;
  temperature?: number;
  stream: boolean;
  signal: AbortSignal;
  fetchImpl: typeof fetch;
};
export type ListRequest = Pick<SendRequest, "baseUrl" | "key" | "signal" | "fetchImpl">;

// How an answer ended: whole, or cut short by the token limit. Each client reads it out of its own
// style's answer.
export type Finish = "stop" | "length";

// What each client module provides: the answer as pieces of text (one piece when not streaming) that end
// with how it ended, and the provider's model ids.
export type Client = {
  send(req: SendRequest): AsyncGenerator<string, Finish>;
  models(req: ListRequest): Promise<string[]>;
};

export class ProviderFailure extends Error {}

// A rejection from the network itself: refused, no such host, a redirect refused, the connection cut,
// or the request aborted (ask.ts tells a timeout and the caller's abort apart by their signals).
export const connectionFailed = (err: unknown): ProviderFailure =>
  new ProviderFailure(`the connection failed: ${err instanceof Error ? err.message : String(err)}`);

export const typeOf = (res: Response): string => res.headers.get("content-type") || "no content type";

const EXCERPT_BYTES = 8192; // of an error or a wrong-kind body: enough to say what went wrong

// The most of one reply that is held in memory: a whole body, one event of a stream, or the text of an
// answer as it is put together. A real reply is nowhere near it; without it a provider that never stops
// sending is read until the time limit, all of it held. Mutable so tests can shorten it.
export const LIMITS = { replyMiB: 16 };
export const replyLimit = (): number => LIMITS.replyMiB * 1024 * 1024;
export const tooMuch = (): ProviderFailure => new ProviderFailure(`sent more than ${LIMITS.replyMiB} MiB in one reply, so reading it stopped`);

// The start of a body: at least `atLeast` bytes of it when it has that many, and whether that was all
// of it. When it was not, the rest is left unread; cancelling the body does not close the connection,
// so ask.ts drops the request by aborting its signal when the exchange is over.
async function bodyStart(res: Response, atLeast: number): Promise<{ bytes: Buffer; whole: boolean }> {
  if (res.body === null) return { bytes: Buffer.alloc(0), whole: true };
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  let whole = false;
  try {
    while (size < atLeast) {
      const next = await reader.read();
      if (next.done) {
        whole = true;
        break;
      }
      parts.push(next.value);
      size += next.value.length;
    }
  } catch (err) {
    throw connectionFailed(err);
  }
  if (!whole) await reader.cancel();
  return { bytes: Buffer.concat(parts), whole };
}

// The start of a body that is only going into an error message; the rest is left unread.
export async function bodyExcerpt(res: Response): Promise<string> {
  const { bytes } = await bodyStart(res, EXCERPT_BYTES);
  return new TextDecoder().decode(bytes.subarray(0, EXCERPT_BYTES));
}

// A whole body, which may not be longer than a reply may be.
export async function bodyText(res: Response): Promise<string> {
  const { bytes, whole } = await bodyStart(res, replyLimit() + 1);
  if (!whole) throw tooMuch();
  return new TextDecoder().decode(bytes);
}

export async function call(req: {
  fetchImpl: typeof fetch;
  signal: AbortSignal;
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: unknown;
}): Promise<Response> {
  const json = req.body !== undefined;
  const init: RequestInit = {
    method: req.method,
    headers: json ? { ...req.headers, "content-type": "application/json" } : req.headers,
    body: json ? JSON.stringify(req.body) : undefined,
    redirect: "error", // a provider's address is the address: a redirect could carry the key elsewhere
    signal: req.signal,
  };
  let res: Response;
  try {
    res = await req.fetchImpl(req.url, init);
  } catch (err) {
    throw connectionFailed(err);
  }
  if (!res.ok) throw new ProviderFailure(`answered HTTP ${res.status}: ${await bodyExcerpt(res)}`);
  return res;
}

export async function readJson(res: Response): Promise<unknown> {
  const text = await bodyText(res);
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderFailure(`answered with something that is not JSON (${typeOf(res)}): ${text}`);
  }
}

// The ids in a model list (data[].id). An entry that is not a usable model id is left out (providers.ts
// owns that rule); an answer with no list at all is the provider's failure.
export function listedModels(json: unknown): string[] {
  const data = (json as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) throw new ProviderFailure(`answered without a model list (data[].id): ${JSON.stringify(json)}`);
  return modelIdsAmong(data.map((m) => (m as { id?: unknown } | null)?.id));
}
