// Domain rule: the HTTP exchange the three API clients share, and where a provider's failure is told
// apart from ours. One request (never following a redirect), its answer read as text, JSON or a model
// list, and ProviderFailure: what the network refusing, a non-2xx answer or an answer of the wrong shape
// becomes. Nothing else is turned into one, so a bug of ours still surfaces as itself. Nothing here knows
// an API style: each client owns what goes into a request and what it reads out of the answer. A
// ProviderFailure's message may hold whatever the provider sent, the key included; ask.ts redacts it
// before it goes anywhere.
import type { AskMessage } from "../ask";
import type { Level } from "../roles";

export type SendRequest = {
  baseUrl: string;
  key: string | null;
  model: string;
  level: Level | null;
  messages: AskMessage[];
  stream: boolean;
  signal: AbortSignal;
  fetchImpl: typeof fetch;
};
export type ListRequest = Pick<SendRequest, "baseUrl" | "key" | "signal" | "fetchImpl">;

// What each client module provides: the answer as pieces of text (one piece when not streaming), and the
// provider's model ids.
export type Client = {
  send(req: SendRequest): AsyncIterable<string>;
  models(req: ListRequest): Promise<string[]>;
};

export class ProviderFailure extends Error {}

// A rejection from the network itself: refused, no such host, a redirect refused, the connection cut,
// or the request aborted (ask.ts tells a timeout and the caller's abort apart by their signals).
export const connectionFailed = (err: unknown): ProviderFailure =>
  new ProviderFailure(`the connection failed: ${err instanceof Error ? err.message : String(err)}`);

export const typeOf = (res: Response): string => res.headers.get("content-type") || "no content type";

export async function bodyText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch (err) {
    throw connectionFailed(err);
  }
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
  if (!res.ok) throw new ProviderFailure(`answered HTTP ${res.status}: ${await bodyText(res)}`);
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

export function modelIds(json: unknown): string[] {
  const data = (json as { data?: unknown } | null)?.data;
  if (!Array.isArray(data) || !data.every((m) => typeof m?.id === "string" && m.id !== "")) {
    throw new ProviderFailure(`answered without a model list (data[].id): ${JSON.stringify(json)}`);
  }
  return [...new Set(data.map((m: { id: string }) => m.id))];
}
