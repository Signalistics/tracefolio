// Domain rule: talking to model providers. The one place that sends a prompt, or a request for the model
// list, to a provider: it picks the provider (a person's role, or a choice the person may use), unseals
// the key, holds the request to its time limit and the caller's signal, and turns anything that went
// wrong into a ModelError that names the provider and never holds the key. The API styles themselves are
// in clients/.
import type { Database } from "bun:sqlite";
import type { Config } from "../../config";
import { ClientGoneError } from "../clientgone";
import type { ApiStyle } from "./catalog";
import * as anthropic from "./clients/anthropic";
import * as openaiChat from "./clients/openai-chat";
import * as openaiResponses from "./clients/openai-responses";
import { ProviderFailure, replyLimit, tooMuch, type AskMessage, type Client, type Finish } from "./clients/wire";
import { ModelError, type ModelErrorCode } from "./errors";
import { providerById, providerKey, setDiscovered, usableProvider, type Provider } from "./providers";
import { checkedChoice, checkedPerson, resolve, type Level, type ModelChoice, type Slot } from "./roles";

export type { AskImage, AskMessage, Finish } from "./clients/wire";
export type AskInput = {
  slot?: Slot;
  choice?: ModelChoice;
  messages: AskMessage[];
  maxTokens?: number;
  temperature?: number;
  onText?: (whole: string, delta: string) => void; // given: the answer is streamed and each piece passed on
  signal?: AbortSignal;
};
// finish: "stop" for a whole answer, "length" for one the provider cut short at its token limit.
export type Answer = { text: string; provider: string; model: string; level: Level | null; finish: Finish };

// Mutable so tests can shorten them.
export const TIMEOUTS = { discoveryMs: 15_000, testMs: 15_000, askMs: 300_000 };

const CLIENTS: Record<ApiStyle, Client> = { "openai-chat": openaiChat, "openai-responses": openaiResponses, anthropic };
const ROLES = ["user", "assistant", "system"] as const;
const IMAGE_TYPE = /^image\/[a-z0-9.+-]+$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const EXCERPT = 500; // characters of a provider's own words kept in an error message
const REDACTED = "[redacted]";
const ADDRESS = "[address]";
const PARTIAL_KEY = 4; // the shortest end of a key worth taking out: fewer characters say nothing of it
const TEST_PROMPT = "Reply with the single word: ready";

// An error thrown by the caller's own onText, carried past the provider-error handling unchanged.
class CallerFault {
  constructor(readonly error: unknown) {}
}

function checkedMessages(messages: unknown): AskMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) throw new ModelError("bad_request", "ask needs at least one message");
  for (const m of messages as AskMessage[]) {
    if (typeof m !== "object" || m === null || !ROLES.includes(m.role) || typeof m.text !== "string") {
      throw new ModelError("bad_request", `a message is a role (${ROLES.join(", ")}) and its text`);
    }
    if (m.images === undefined) continue;
    if (m.role !== "user" || !Array.isArray(m.images)) throw new ModelError("bad_request", "only a user message can carry images");
    for (const image of m.images) {
      if (typeof image?.mediaType !== "string" || !IMAGE_TYPE.test(image.mediaType) || typeof image.base64 !== "string" || !BASE64.test(image.base64)) {
        throw new ModelError("bad_request", "an image is an image/* media type and its bytes in base64");
      }
    }
  }
  return messages as AskMessage[];
}

function target(db: Database, person: string, input: AskInput): { provider: Provider; choice: ModelChoice } {
  if ((input.slot === undefined) === (input.choice === undefined)) throw new ModelError("bad_request", "ask needs a role or a choice, one of the two");
  if (input.slot !== undefined) {
    const { provider, choice } = resolve(db, person, input.slot);
    return { provider, choice };
  }
  const choice = checkedChoice(input.choice!);
  return { provider: usableProvider(db, person, choice.providerId), choice };
}

// The key, in every form a provider might echo it back in, taken out of its words. A provider's body is
// read only in part (wire.ts) and comes last in the message, so the message may also end partway into a
// key: that start of a key goes too.
function redact(text: string, key: string | null): string {
  if (key === null) return text;
  const forms = new Set([key, JSON.stringify(key).slice(1, -1), key.replaceAll("/", "\\/"), encodeURIComponent(key)]);
  let out = text;
  for (const form of forms) out = out.replaceAll(form, REDACTED);
  for (const form of forms) {
    for (let n = Math.min(form.length - 1, out.length); n >= PARTIAL_KEY; n--) {
      if (out.endsWith(form.slice(0, n))) {
        out = out.slice(0, -n) + REDACTED;
        break;
      }
    }
  }
  return out;
}

// Redacted first, then cut short, so a cut never leaves part of a key behind. The provider's address
// goes too: the network's own words can name it (a refused redirect does), and only an admin is shown
// an instance provider's address. Exported so other provider-backed domains (tts) share one redactor.
export function redactExcerpt(text: string, key: string | null, baseUrl: string): string {
  const clean = redact(text, key).replaceAll(baseUrl, ADDRESS);
  return clean.length > EXCERPT ? `${clean.slice(0, EXCERPT)}...` : clean;
}

const excerpt = redactExcerpt;

// Runs one exchange with a provider under its time limit and the caller's signal. A caller's abort comes
// back as ClientGoneError: nobody is waiting for the answer. A provider's failure (clients/wire.ts says what counts: the network
// refusing, a non-2xx answer, an answer of the wrong shape) is provider_timeout when the limit ran out,
// else provider_error with the provider's words, key redacted. Anything else is ours and comes back as
// it is.
// The signal handed to `work` also aborts once the exchange is over, however it ended. Cancelling a
// body in Bun does not stop its request: what the provider still sends goes on arriving, and is thrown
// away, until the request's signal aborts. So a body left unread (an error excerpt, a reply past its
// limit, a stream left early) is dropped here.
async function exchange<T>(provider: Provider, key: string | null, ms: number, caller: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const timeout = AbortSignal.timeout(ms);
  const over = new AbortController();
  try {
    return await work(AbortSignal.any(caller === undefined ? [timeout, over.signal] : [timeout, caller, over.signal]));
  } catch (err) {
    if (err instanceof CallerFault) throw err.error;
    if (caller?.aborted) throw new ClientGoneError();
    if (!(err instanceof ProviderFailure)) throw err;
    if (timeout.aborted) throw new ModelError("provider_timeout", `${provider.name} did not answer within ${ms / 1000} s`);
    throw new ModelError("provider_error", `${provider.name}: ${excerpt(err.message, key, provider.baseUrl)}`);
  } finally {
    over.abort();
  }
}

async function run(db: Database, cfg: Pick<Config, "modelSecret">, person: string, input: AskInput, fetchImpl: typeof fetch, ms: number): Promise<Answer> {
  checkedPerson(person);
  const messages = checkedMessages(input.messages);
  const { provider, choice } = target(db, person, input);
  const key = providerKey(db, cfg, provider.id);
  const { onText } = input;
  const { text, finish } = await exchange(provider, key, ms, input.signal, async (signal) => {
    let whole = "";
    const req = {
      baseUrl: provider.baseUrl,
      key,
      model: choice.model,
      level: choice.level,
      messages,
      maxTokens: input.maxTokens,
      temperature: input.temperature,
      stream: onText !== undefined,
      signal,
      fetchImpl,
    };
    // Driven by hand: `for await` would drop the client's return value, which says how the answer ended.
    const sending = CLIENTS[provider.api].send(req);
    try {
      let step = await sending.next();
      while (!step.done) {
        const delta = step.value;
        if (whole.length + delta.length > replyLimit()) throw tooMuch(); // before the caller is handed more
        whole += delta;
        try {
          onText?.(whole, delta);
        } catch (err) {
          throw new CallerFault(err);
        }
        step = await sending.next();
      }
      return { text: whole, finish: step.value };
    } catch (err) {
      // As `for await` does on leaving by a throw: the client closes what it holds (the value is unused), and
      // the error that ended the loop stands over one from closing. After a normal end there is nothing to close.
      await sending.return("stop").catch(() => {});
      throw err;
    }
  });
  return { text, provider: provider.name, model: choice.model, level: choice.level, finish };
}

// Asks the person's model (by role, or a choice of a provider they may use) and returns the answer;
// reasoning and thinking text never come back.
export function ask(db: Database, cfg: Pick<Config, "modelSecret">, person: string, input: AskInput, fetchImpl: typeof fetch = fetch): Promise<Answer> {
  return run(db, cfg, person, input, fetchImpl, TIMEOUTS.askMs);
}

// Asks the provider which models it has and stores the list; when that fails, nothing is stored. Not done
// for a person: the caller decides who may refresh which provider's list.
export async function discover(
  db: Database, cfg: Pick<Config, "modelSecret">, providerId: string, fetchImpl: typeof fetch = fetch, signal?: AbortSignal,
): Promise<string[]> {
  const provider = providerById(db, providerId);
  const key = providerKey(db, cfg, provider.id);
  const models = await exchange(provider, key, TIMEOUTS.discoveryMs, signal, (combined) =>
    CLIENTS[provider.api].models({ baseUrl: provider.baseUrl, key, signal: combined, fetchImpl }));
  setDiscovered(db, provider.id, models, new Date());
  return models;
}

// Who may refresh a provider's models: an admin for an instance provider; for a personal key its owner
// and nobody else. Another person's key answers as an id that does not exist (forbidden, as when saving
// a role), so the answer never says whether it is there. `admin` is the caller's answer to whether this person is an admin.
export async function refreshModels(
  db: Database, cfg: Pick<Config, "modelSecret">, person: string, admin: boolean, providerId: string, fetchImpl: typeof fetch = fetch, signal?: AbortSignal,
): Promise<string[]> {
  checkedPerson(person);
  const provider = usableProvider(db, person, providerId); // a missing id and another person's key answer alike
  if (provider.owner === null && !admin) throw new ModelError("forbidden", "only an admin can refresh an instance provider's models");
  return discover(db, cfg, provider.id, fetchImpl, signal);
}

// What a failed discovery says when the provider is saved all the same: only a provider's own failure
// counts (it was asked and could not answer, or its key cannot be read); anything else is ours and
// propagates.
const DISCOVERY_FAILURES: ModelErrorCode[] = ["provider_error", "provider_timeout", "key_unreadable"];

// Saves a provider or key, then asks the provider for its models once. A save that is refused stops
// there (nothing is asked); a provider that cannot answer never undoes the save: the answer carries what
// went wrong as `discoveryError`, with the provider as it now stands.
export async function saveThenDiscover(
  db: Database, cfg: Pick<Config, "modelSecret">, save: () => Provider, fetchImpl: typeof fetch = fetch, signal?: AbortSignal,
): Promise<{ provider: Provider; discoveryError?: string }> {
  const saved = save();
  try {
    await discover(db, cfg, saved.id, fetchImpl, signal);
    return { provider: providerById(db, saved.id) };
  } catch (err) {
    if (!(err instanceof ModelError) || !DISCOVERY_FAILURES.includes(err.code)) throw err;
    return { provider: providerById(db, saved.id), discoveryError: err.message };
  }
}

// One short question to the model a role comes to, to show the role works.
export async function testRole(
  db: Database, cfg: Pick<Config, "modelSecret">, person: string, slot: Slot, fetchImpl: typeof fetch = fetch, signal?: AbortSignal,
): Promise<{ text: string; model: string }> {
  const answer = await run(db, cfg, person, { slot, messages: [{ role: "user", text: TEST_PROMPT }], signal }, fetchImpl, TIMEOUTS.testMs);
  return { text: answer.text, model: answer.model };
}
