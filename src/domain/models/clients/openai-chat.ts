// Domain rule: the OpenAI Chat Completions style. POST <base>/chat/completions, the key as a bearer
// token, the level as reasoning_effort (left out for off and none), images as data URLs. Model list:
// GET <base>/models. The Responses style shares the key header, the level rule, data URLs and the model
// list with this one, and takes them from here.
import type { Level } from "../roles";
import { cutOff, DONE, events } from "./sse";
import { call, listedModels, ProviderFailure, readJson, type AskMessage, type ListRequest, type SendRequest } from "./wire";

export const bearer = (key: string | null): Record<string, string> => (key === null ? {} : { authorization: `Bearer ${key}` });

// The effort to ask for: none when the level is off or not set (the provider's own default).
export const effortOf = (level: Level | null): Exclude<Level, "off"> | null => (level === null || level === "off" ? null : level);

export const dataUrl = (image: NonNullable<AskMessage["images"]>[number]): string => `data:${image.mediaType};base64,${image.base64}`;

function content(m: AskMessage) {
  if (m.images === undefined || m.images.length === 0) return m.text;
  return [{ type: "text", text: m.text }, ...m.images.map((i) => ({ type: "image_url", image_url: { url: dataUrl(i) } }))];
}

type Chunk = { choices?: { delta?: { content?: unknown }; finish_reason?: unknown }[]; error?: unknown };
type Answer = { choices?: { message?: { content?: unknown } }[] };

export async function* send(req: SendRequest): AsyncIterable<string> {
  const effort = effortOf(req.level);
  const body = {
    model: req.model,
    messages: req.messages.map((m) => ({ role: m.role, content: content(m) })),
    stream: req.stream,
    ...(effort === null ? {} : { reasoning_effort: effort }),
  };
  const res = await call({ fetchImpl: req.fetchImpl, signal: req.signal, url: `${req.baseUrl}/chat/completions`, method: "POST", headers: bearer(req.key), body });
  if (!req.stream) {
    const answer = (await readJson(res)) as Answer;
    const message = answer?.choices?.[0]?.message;
    if (message === undefined) throw new ProviderFailure(`answered without a message: ${JSON.stringify(answer)}`);
    yield typeof message.content === "string" ? message.content : ""; // reasoning_content is never the answer
    return;
  }
  // Finished at [DONE] or at a finish_reason: some compatible servers send only the one or the other.
  let finished = false;
  for await (const data of events(res)) {
    if (data === DONE) {
      finished = true;
      continue;
    }
    const chunk = data as Chunk;
    if (chunk?.error !== undefined) throw new ProviderFailure(`sent an error: ${JSON.stringify(chunk.error)}`);
    const choice = chunk?.choices?.[0];
    const delta = choice?.delta?.content;
    if (typeof delta === "string" && delta !== "") yield delta;
    if (typeof choice?.finish_reason === "string") finished = true;
  }
  if (!finished) throw cutOff();
}

export async function models(req: ListRequest): Promise<string[]> {
  const res = await call({ fetchImpl: req.fetchImpl, signal: req.signal, url: `${req.baseUrl}/models`, method: "GET", headers: bearer(req.key) });
  return listedModels(await readJson(res));
}
