// Domain rule: the OpenAI Chat Completions style. POST <base>/chat/completions, the key as a bearer
// token, the level as reasoning_effort (left out when none is set), images as data URLs. An answer cut
// short by the token limit has finish_reason "length". Model list: GET <base>/models. The Responses style
// shares the key header, data URLs and the model list with this one, and takes them from here.
import { cutOff, DONE, events } from "./sse";
import { call, listedModels, ProviderFailure, readJson, type AskMessage, type Finish, type ListRequest, type SendRequest } from "./wire";

export const bearer = (key: string | null): Record<string, string> => (key === null ? {} : { authorization: `Bearer ${key}` });

export const dataUrl = (image: NonNullable<AskMessage["images"]>[number]): string => `data:${image.mediaType};base64,${image.base64}`;

function content(m: AskMessage) {
  if (m.images === undefined || m.images.length === 0) return m.text;
  const parts: unknown[] = [];
  if (m.text.length > 0) parts.push({ type: "text", text: m.text });
  for (const i of m.images) parts.push({ type: "image_url", image_url: { url: dataUrl(i) } });
  return parts;
}

type Chunk = { choices?: { delta?: { content?: unknown }; finish_reason?: unknown }[]; error?: unknown };
type Answer = { choices?: { message?: { content?: unknown } | null; finish_reason?: unknown }[] };

const finishOf = (reason: unknown): Finish => (reason === "length" ? "length" : "stop");

// The answer in a message's or a delta's content: the string itself, or, where a service sends a list
// of parts with the model's thinking among them, its text parts. reasoning_content and thinking parts
// are never the answer.
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part?.type === "text" && typeof part.text === "string" ? part.text : "")).join("");
}

export async function* send(req: SendRequest): AsyncGenerator<string, Finish> {
  const body = {
    model: req.model,
    messages: req.messages.map((m) => ({ role: m.role, content: content(m) })),
    stream: req.stream,
    ...(req.level === null ? {} : { reasoning_effort: req.level }),
    ...(req.maxTokens === undefined ? {} : req.level === null ? { max_tokens: req.maxTokens } : { max_completion_tokens: req.maxTokens }),
    ...(req.temperature === undefined || req.level !== null ? {} : { temperature: req.temperature }),
  };
  const res = await call({ fetchImpl: req.fetchImpl, signal: req.signal, url: `${req.baseUrl}/chat/completions`, method: "POST", headers: bearer(req.key), body });
  if (!req.stream) {
    const answer = (await readJson(res)) as Answer;
    const choice = answer?.choices?.[0];
    const message = choice?.message;
    if (message === null || typeof message !== "object") throw new ProviderFailure(`answered without a message: ${JSON.stringify(answer)}`);
    yield textOf(message.content);
    return finishOf(choice?.finish_reason);
  }
  // Finished at [DONE] or at a finish_reason: some compatible servers send only the one or the other.
  let finished = false;
  let finish: Finish = "stop";
  for await (const data of events(res)) {
    if (data === DONE) {
      finished = true;
      continue;
    }
    const chunk = data as Chunk;
    if (chunk?.error !== undefined) throw new ProviderFailure(`sent an error: ${JSON.stringify(chunk.error)}`);
    const choice = chunk?.choices?.[0];
    const delta = textOf(choice?.delta?.content);
    if (delta !== "") yield delta;
    if (typeof choice?.finish_reason === "string") {
      finished = true;
      finish = finishOf(choice.finish_reason);
    }
  }
  if (!finished) throw cutOff();
  return finish;
}

export async function models(req: ListRequest): Promise<string[]> {
  const res = await call({ fetchImpl: req.fetchImpl, signal: req.signal, url: `${req.baseUrl}/models`, method: "GET", headers: bearer(req.key) });
  return listedModels(await readJson(res));
}
