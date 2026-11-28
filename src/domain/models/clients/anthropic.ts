// Domain rule: the Anthropic Messages style. POST <base>/v1/messages with x-api-key and
// anthropic-version, system messages apart from the conversation, images as a base64 source. A level
// turns on extended thinking with its budget (off and none send none), and max_tokens leaves room for
// the answer after it. The answer is the text blocks; thinking blocks are never the answer.
// Model list: GET <base>/v1/models.
import type { Level } from "../roles";
import { cutOff, events } from "./sse";
import { call, listedModels, ProviderFailure, readJson, type AskMessage, type ListRequest, type SendRequest } from "./wire";

const VERSION = "2023-06-01";
const BUDGETS = { low: 2048, medium: 8192, high: 24576 } as const;
const ANSWER_TOKENS = 8192; // room for the answer itself, thinking or not
const MAX_LISTED = 1000; // the list comes in pages of 20 unless asked for more; 1000 is its largest page

const headers = (key: string | null): Record<string, string> => ({ "anthropic-version": VERSION, ...(key === null ? {} : { "x-api-key": key }) });

function thinking(level: Level | null) {
  if (level === null || level === "off") return { max_tokens: ANSWER_TOKENS };
  const budget = BUDGETS[level];
  return { max_tokens: budget + ANSWER_TOKENS, thinking: { type: "enabled", budget_tokens: budget } };
}

// Images before the text that asks about them, as Anthropic advises.
function content(m: AskMessage) {
  if (m.images === undefined || m.images.length === 0) return m.text;
  return [...m.images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mediaType, data: i.base64 } })), { type: "text", text: m.text }];
}

type Event = { type?: unknown; delta?: { type?: unknown; text?: unknown }; error?: unknown };
type Answer = { content?: { type?: unknown; text?: unknown }[] };

function textOf(answer: Answer): string {
  if (!Array.isArray(answer?.content)) throw new ProviderFailure(`answered without content: ${JSON.stringify(answer)}`);
  return answer.content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("");
}

export async function* send(req: SendRequest): AsyncIterable<string> {
  const system = req.messages.filter((m) => m.role === "system").map((m) => m.text);
  const body = {
    model: req.model,
    ...(system.length === 0 ? {} : { system: system.join("\n\n") }),
    messages: req.messages.filter((m) => m.role !== "system").map((m) => ({ role: m.role, content: content(m) })),
    stream: req.stream,
    ...thinking(req.level),
  };
  const res = await call({ fetchImpl: req.fetchImpl, signal: req.signal, url: `${req.baseUrl}/v1/messages`, method: "POST", headers: headers(req.key), body });
  if (!req.stream) {
    yield textOf((await readJson(res)) as Answer);
    return;
  }
  let finished = false;
  for await (const data of events(res)) {
    const event = data as Event;
    if (event?.type === "error") throw new ProviderFailure(`sent an error: ${JSON.stringify(event.error ?? event)}`);
    const delta = event?.delta;
    if (event?.type === "content_block_delta" && delta?.type === "text_delta" && typeof delta.text === "string" && delta.text !== "") yield delta.text;
    if (event?.type === "message_stop") finished = true;
  }
  if (!finished) throw cutOff();
}

export async function models(req: ListRequest): Promise<string[]> {
  const url = `${req.baseUrl}/v1/models?limit=${MAX_LISTED}`;
  return listedModels(await readJson(await call({ fetchImpl: req.fetchImpl, signal: req.signal, url, method: "GET", headers: headers(req.key) })));
}
