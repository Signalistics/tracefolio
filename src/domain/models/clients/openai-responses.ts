// Domain rule: the OpenAI Responses style. POST <base>/responses with the messages as input items, the
// level as reasoning.effort (left out when none is set), images as input_image, and store: false so the
// provider keeps nothing. The answer is the output_text parts of its message items; reasoning items are
// never the answer. An answer that ends incomplete because of max_output_tokens is cut short by the token
// limit, which is an answer; incomplete for any other reason, streamed or not, is the provider's failure.
// Key header, data URLs and the model list are the Chat style's (openai-chat.ts).
import { bearer, dataUrl } from "./openai-chat";
import { cutOff, events } from "./sse";
import { call, ProviderFailure, readJson, type AskMessage, type Finish, type SendRequest } from "./wire";

export { models } from "./openai-chat";

function content(m: AskMessage) {
  if (m.images === undefined || m.images.length === 0) return m.text;
  const parts: unknown[] = [];
  if (m.text.length > 0) parts.push({ type: "input_text", text: m.text });
  for (const i of m.images) parts.push({ type: "input_image", image_url: dataUrl(i) });
  return parts;
}

type IncompleteDetails = { reason?: unknown } | null;
type Event = { type?: unknown; delta?: unknown; response?: { error?: unknown; incomplete_details?: IncompleteDetails } };
type Answer = { status?: unknown; incomplete_details?: IncompleteDetails; output?: { type?: unknown; content?: { type?: unknown; text?: unknown }[] }[] };

const hitTokenLimit = (details: IncompleteDetails | undefined): boolean => details?.reason === "max_output_tokens";

// An answer left incomplete for a reason other than the token limit, in one wording for a body and a stream.
const leftIncomplete = (details: IncompleteDetails | undefined, whole: unknown): ProviderFailure =>
  new ProviderFailure(`the answer was cut off: ${JSON.stringify(details ?? whole)}`);

function textOf(answer: Answer): string {
  if (!Array.isArray(answer?.output)) throw new ProviderFailure(`answered without output: ${JSON.stringify(answer)}`);
  return answer.output
    .filter((item) => item?.type === "message" && Array.isArray(item.content))
    .flatMap((item) => item.content!)
    .filter((part) => part?.type === "output_text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("");
}

export async function* send(req: SendRequest): AsyncGenerator<string, Finish> {
  const body = {
    model: req.model,
    input: req.messages.map((m) => ({ role: m.role, content: content(m) })),
    stream: req.stream,
    store: false, // nothing kept on the provider's side
    ...(req.level === null ? {} : { reasoning: { effort: req.level } }),
    ...(req.maxTokens === undefined ? {} : { max_output_tokens: req.maxTokens }),
    ...(req.temperature === undefined || req.level !== null ? {} : { temperature: req.temperature }),
  };
  const res = await call({ fetchImpl: req.fetchImpl, signal: req.signal, url: `${req.baseUrl}/responses`, method: "POST", headers: bearer(req.key), body });
  if (!req.stream) {
    const answer = (await readJson(res)) as Answer;
    const text = textOf(answer);
    const incomplete = answer.status === "incomplete";
    const tokenLimit = incomplete && hitTokenLimit(answer.incomplete_details);
    if (incomplete && !tokenLimit) throw leftIncomplete(answer.incomplete_details, answer);
    yield text;
    return tokenLimit ? "length" : "stop";
  }
  let finished = false;
  let finish: Finish = "stop";
  for await (const data of events(res)) {
    const event = data as Event;
    if (event?.type === "error") throw new ProviderFailure(`sent an error: ${JSON.stringify(event)}`);
    if (event?.type === "response.failed") throw new ProviderFailure(`failed: ${JSON.stringify(event.response?.error ?? event)}`);
    if (event?.type === "response.incomplete") {
      const details = event.response?.incomplete_details;
      if (!hitTokenLimit(details)) throw leftIncomplete(details, event);
      finished = true;
      finish = "length";
    }
    if (event?.type === "response.output_text.delta" && typeof event.delta === "string" && event.delta !== "") yield event.delta;
    if (event?.type === "response.completed") finished = true;
  }
  if (!finished) throw cutOff();
  return finish;
}
