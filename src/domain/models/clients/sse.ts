// Domain rule: the wire the three API clients share. One request to a provider (never following a
// redirect), its answer read as JSON or as a server-sent event stream, a model list read from data[].id,
// and ProviderFailure, what a bad answer becomes. Nothing here knows an API style: each client owns what
// goes into a request and what it reads out of the answer. A ProviderFailure's message may hold whatever
// the provider sent, the key included; ask.ts redacts it before it goes anywhere.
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

export async function call(req: {
  fetchImpl: typeof fetch;
  signal: AbortSignal;
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: unknown;
}): Promise<Response> {
  const json = req.body !== undefined;
  const res = await req.fetchImpl(req.url, {
    method: req.method,
    headers: json ? { ...req.headers, "content-type": "application/json" } : req.headers,
    body: json ? JSON.stringify(req.body) : undefined,
    redirect: "error", // a provider's address is the address: a redirect could carry the key elsewhere
    signal: req.signal,
  });
  if (!res.ok) throw new ProviderFailure(`answered HTTP ${res.status}: ${await res.text()}`);
  return res;
}

const typeOf = (res: Response): string => res.headers.get("content-type") || "no content type";

export async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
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

function parsed(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    throw new ProviderFailure(`sent an event that is not JSON: ${data}`);
  }
}

const DATA = /^data: ?/;

// The data of each event in a server-sent event stream, as JSON, until the stream ends or sends [DONE].
// Every style puts the event's kind in the data (`type`, or `choices`), so `event:` lines are not needed
// and are passed over, as are comments and ids.
export async function* events(res: Response): AsyncGenerator<unknown> {
  if (!typeOf(res).includes("text/event-stream")) throw new ProviderFailure(`did not stream: it answered ${typeOf(res)}: ${await res.text()}`);
  if (res.body === null) return;
  let data: string[] = [];
  // One line of the stream; a blank line ends an event. Returns true at [DONE].
  const feed = function* (line: string): Generator<unknown, boolean> {
    if (line !== "") {
      if (DATA.test(line)) data.push(line.replace(DATA, ""));
      return false;
    }
    const text = data.join("\n");
    data = [];
    if (text === "[DONE]") return true;
    if (text !== "") yield parsed(text);
    return false;
  };
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop()!;
    for (const line of lines) if (yield* feed(line)) return;
  }
  for (const line of [buffer, ""]) if (yield* feed(line)) return; // a stream may end without a last blank line
}
