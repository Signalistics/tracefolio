// Domain rule: the Anthropic Messages style. POST <base>/v1/messages with x-api-key and
// anthropic-version, system messages apart from the conversation, images as a base64 source. A level
// turns on adaptive thinking with the level as its effort, and max_tokens leaves room for the thinking
// and the answer; no level sends neither (the model's own). The answer is the text blocks; thinking
// blocks are never the answer. An answer cut short by the token limit has stop_reason "max_tokens".
// Model list: GET <base>/v1/models.
import type { Level } from "../roles";
import { cutOff, events } from "./sse";
import { call, listedModels, ProviderFailure, readJson, type AskMessage, type Finish, type ListRequest, type SendRequest } from "./wire";

const VERSION = "2023-06-01";
const ANSWER_TOKENS = 8192; // room for the answer when the model does not think
const THINKING_TOKENS = 32768; // room for the thinking and the answer after it
const MAX_LISTED = 1000; // the list comes in pages of 20 unless asked for more; 1000 is its largest page

const headers = (key: string | null): Record<string, string> => ({ "anthropic-version": VERSION, ...(key === null ? {} : { "x-api-key": key }) });

function thinking(level: Level | null, maxTokens?: number) {
  if (level === null) return { max_tokens: maxTokens ?? ANSWER_TOKENS };
  return { max_tokens: Math.max(THINKING_TOKENS, maxTokens ?? 0), thinking: { type: "adaptive" }, output_config: { effort: level } };
}

// Images before the text that asks about them, as Anthropic advises.
function content(m: AskMessage) {
  if (m.images === undefined || m.images.length === 0) return m.text;
  const parts: unknown[] = m.images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mediaType, data: i.base64 } }));
  if (m.text.length > 0) parts.push({ type: "text", text: m.text });
  return parts;
}

type Event = { type?: unknown; delta?: { type?: unknown; text?: unknown; stop_reason?: unknown }; error?: unknown };
type Answer = { stop_reason?: unknown; content?: { type?: unknown; text?: unknown }[] };

const finishOf = (stopReason: unknown): Finish => (stopReason === "max_tokens" ? "length" : "stop");

function textOf(answer: Answer): string {
  if (!Array.isArray(answer?.content)) throw new ProviderFailure(`answered without content: ${JSON.stringify(answer)}`);
  return answer.content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("");
}

export async function* send(req: SendRequest): AsyncGenerator<string, Finish> {
  const system = req.messages.filter((m) => m.role === "system").map((m) => m.text);
  const body = {
    model: req.model,
    ...(system.length === 0 ? {} : { system: system.join("\n\n") }),
    messages: req.messages.filter((m) => m.role !== "system").map((m) => ({ role: m.role, content: content(m) })),
    stream: req.stream,
    ...thinking(req.level, req.maxTokens),
    ...(req.temperature === undefined || req.level !== null ? {} : { temperature: Math.min(1, req.temperature) }),
  };
  const res = await call({ fetchImpl: req.fetchImpl, signal: req.signal, url: `${req.baseUrl}/v1/messages`, method: "POST", headers: headers(req.key), body });
  if (!req.stream) {
    const answer = (await readJson(res)) as Answer;
    yield textOf(answer);
    return finishOf(answer.stop_reason);
  }
  let finished = false;
  let finish: Finish = "stop";
  for await (const data of events(res)) {
    const event = data as Event;
    if (event?.type === "error") throw new ProviderFailure(`sent an error: ${JSON.stringify(event.error ?? event)}`);
    const delta = event?.delta;
    if (event?.type === "content_block_delta" && delta?.type === "text_delta" && typeof delta.text === "string" && delta.text !== "") yield delta.text;
    if (event?.type === "message_delta" && typeof delta?.stop_reason === "string") finish = finishOf(delta.stop_reason); // a later one with only usage leaves it
    if (event?.type === "message_stop") finished = true;
  }
  if (!finished) throw cutOff();
  return finish;
}

export async function models(req: ListRequest): Promise<string[]> {
  const url = `${req.baseUrl}/v1/models?limit=${MAX_LISTED}`;
  return listedModels(await readJson(await call({ fetchImpl: req.fetchImpl, signal: req.signal, url, method: "GET", headers: headers(req.key) })));
}
