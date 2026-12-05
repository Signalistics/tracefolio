import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ask, discover, refreshModels, saveThenDiscover, testRole, TIMEOUTS, type AskMessage } from "../src/domain/models/ask";
import type { ApiStyle } from "../src/domain/models/catalog";
import { ClientGoneError } from "../src/domain/clientgone";
import { ModelError, type ModelErrorCode } from "../src/domain/models/errors";
import { addInstanceProvider, addPersonalKey, providersFor, setDiscovered } from "../src/domain/models/providers";
import { setChoice, type Level } from "../src/domain/models/roles";
import { events } from "../src/domain/models/clients/sse";
import { bodyExcerpt, LIMITS, ProviderFailure } from "../src/domain/models/clients/wire";
import { openDb } from "../src/store/db";
import { fakeProvider, LONG_ERROR, MODEL_IDS, THINKING } from "./support/fake-provider";

const cfg = { modelSecret: new TextEncoder().encode("b".repeat(32)) };
const KEY = "sk-inst-0123456789abcdef-KEY1";
const ALICE_KEY = "sk-ant-alice-0123456789-AAAA";
const BOB_KEY = "sk-ant-bob-0123456789-BBBBBB";
const STYLES: ApiStyle[] = ["openai-chat", "openai-responses", "anthropic"];
const ASK_PATH: Record<ApiStyle, string> = { "openai-chat": "/chat/completions", "openai-responses": "/responses", anthropic: "/v1/messages" };
const LIST_PATH: Record<ApiStyle, string> = { "openai-chat": "/models", "openai-responses": "/models", anthropic: "/v1/models" };
const SAVED_TIMEOUTS = { ...TIMEOUTS };
const SAVED_LIMITS = { ...LIMITS };
const SHORT_MS = 300;

const fake = fakeProvider();
let dir: string;
let db: Database;
let ids: Record<ApiStyle, string>; // one instance provider per style, all at the fake, all with KEY

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-ask-"));
  db = openDb(dir);
  ids = Object.fromEntries(
    STYLES.map((api) => [api, addInstanceProvider(db, cfg, { name: `fake-${api}`, baseUrl: fake.url, api, key: KEY }).id]),
  ) as Record<ApiStyle, string>;
  fake.reset();
});
afterEach(async () => {
  Object.assign(TIMEOUTS, SAVED_TIMEOUTS);
  Object.assign(LIMITS, SAVED_LIMITS);
  db.close();
  await rm(dir, { recursive: true, force: true });
});
afterAll(() => fake.stop());

const hello: AskMessage[] = [{ role: "user", text: "Say hello" }];
const choice = (api: ApiStyle, level: Level | null = null, model = "the-model") => ({ providerId: ids[api], model, level });
const lastBody = () => fake.requests.at(-1)!.body;

async function refused(work: Promise<unknown>, code: ModelErrorCode): Promise<ModelError> {
  try {
    await work;
  } catch (e) {
    expect(e).toBeInstanceOf(ModelError);
    expect((e as ModelError).code).toBe(code);
    return e as ModelError;
  }
  throw new Error("expected a ModelError");
}

describe("asking each API style", () => {
  for (const api of STYLES) {
    test(`${api}: a streamed answer arrives in order, onText sees the whole and the piece, reasoning is left out`, async () => {
      const seen: [string, string][] = [];
      const answer = await ask(db, cfg, "alice", { choice: choice(api, null), messages: hello, onText: (whole, delta) => seen.push([whole, delta]) });
      expect(answer).toEqual({ text: "Hello", provider: `fake-${api}`, model: "the-model", level: null, finish: "stop" });
      expect(seen).toEqual([["Hel", "Hel"], ["Hello", "lo"]]);
      expect(answer.text).not.toContain(THINKING);
      const req = fake.requests.at(-1)!;
      expect(req.method).toBe("POST");
      expect(req.path).toBe(ASK_PATH[api]);
      expect(req.body).toMatchObject({ model: "the-model", stream: true });
    });

    test(`${api}: without onText the answer comes in one piece, reasoning left out`, async () => {
      const answer = await ask(db, cfg, "alice", { choice: choice(api), messages: hello });
      expect(answer.text).toBe("Hello");
      expect(lastBody().stream).toBe(false);
    });

    test(`${api}: a stream that ends without its end mark is cut off, a provider_error`, async () => {
      fake.setMode("cut");
      const seen: string[] = [];
      const err = await refused(ask(db, cfg, "alice", { choice: choice(api), messages: hello, onText: (whole) => seen.push(whole) }), "provider_error");
      expect(err.message).toContain(`fake-${api}`);
      expect(err.message).toContain("cut off");
      expect(seen).toEqual(["Hel", "Hello"]);
    });

    test(`${api}: a stream that ends in the style's error is a provider_error carrying it`, async () => {
      fake.setMode("fails-midway");
      const err = await refused(ask(db, cfg, "alice", { choice: choice(api), messages: hello, onText: () => {} }), "provider_error");
      expect(err.message).toContain(`fake-${api}`);
      expect(err.message).toContain({ "openai-chat": "the server went away", "openai-responses": "content_filter", anthropic: "Overloaded" }[api]);
    });

    for (const streamed of [true, false]) {
      const how = streamed ? "streamed" : "not streamed";
      const onText = streamed ? { onText: () => {} } : {};

      test(`${api}: ${how}, an answer cut short by the token limit is finish "length" with the text so far`, async () => {
        fake.setMode("length");
        const answer = await ask(db, cfg, "alice", { choice: choice(api), messages: hello, ...onText });
        expect(answer).toMatchObject({ text: "Hel", finish: "length" });
        expect(lastBody().stream).toBe(streamed);
      });

      test(`${api}: ${how}, a whole answer is finish "stop"`, async () => {
        const answer = await ask(db, cfg, "alice", { choice: choice(api), messages: hello, ...onText });
        expect(answer).toMatchObject({ text: "Hello", finish: "stop" });
        expect(lastBody().stream).toBe(streamed);
      });
    }

    test(`${api}: discovery leaves out entries that are not model ids and keeps the rest`, async () => {
      fake.setMode("odd-list");
      expect(await discover(db, cfg, ids[api])).toEqual(MODEL_IDS);
      expect(providersFor(db, "alice").find((p) => p.id === ids[api])!.models).toEqual(MODEL_IDS);
    });

    test(`${api}: discovery reads data[].id and stores the list and when`, async () => {
      const before = Date.now();
      expect(await discover(db, cfg, ids[api])).toEqual(MODEL_IDS);
      const req = fake.requests.at(-1)!;
      expect([req.method, req.path]).toEqual(["GET", LIST_PATH[api]]);
      expect(req.query).toBe(api === "anthropic" ? "?limit=1000" : "");
      const stored = providersFor(db, "alice").find((p) => p.id === ids[api])!;
      expect(stored.models).toEqual(MODEL_IDS);
      expect(Date.parse(stored.discoveredAt!)).toBeGreaterThanOrEqual(before - 1000);
    });
  }
});

describe("a Responses answer left incomplete for a reason other than the token limit", () => {
  test("is the provider's failure, streamed or not", async () => {
    fake.setMode("fails-midway");
    for (const streamed of [true, false]) {
      const err = await refused(ask(db, cfg, "alice", { choice: choice("openai-responses"), messages: hello, ...(streamed ? { onText: () => {} } : {}) }), "provider_error");
      expect(err.message).toContain("fake-openai-responses");
      expect(err.message).toContain("cut off");
      expect(err.message).toContain("content_filter");
      expect(lastBody().stream).toBe(streamed);
    }
  });
});

describe("how a Chat stream says it finished", () => {
  for (const mode of ["no-done", "done-only"] as const) {
    test(`${mode === "no-done" ? "a finish_reason without [DONE]" : "[DONE] without a finish_reason"} is a whole answer`, async () => {
      fake.setMode(mode);
      expect((await ask(db, cfg, "alice", { choice: choice("openai-chat"), messages: hello, onText: () => {} })).text).toBe("Hello");
    });
  }
});

describe("a Chat answer whose content is a list of parts", () => {
  test("is its text parts, streamed or not, the thinking part left out", async () => {
    fake.setMode("parts");
    expect((await ask(db, cfg, "alice", { choice: choice("openai-chat"), messages: hello })).text).toBe("Hello");
    const seen: string[] = [];
    const streamed = await ask(db, cfg, "alice", { choice: choice("openai-chat"), messages: hello, onText: (whole) => seen.push(whole) });
    expect(streamed.text).toBe("Hello");
    expect(seen).toEqual(["Hel", "Hello"]);
  });
});

describe("what each style sends", () => {
  test("the OpenAI styles send the key as a bearer token; Anthropic as x-api-key with its version", async () => {
    for (const api of STYLES) {
      await ask(db, cfg, "alice", { choice: choice(api), messages: hello });
      await discover(db, cfg, ids[api]);
    }
    const [chat, chatList, responses, responsesList, anthropic, anthropicList] = fake.requests.map((r) => r.headers);
    for (const h of [chat, chatList, responses, responsesList]) {
      expect(h!.authorization).toBe(`Bearer ${KEY}`);
      expect(h!["x-api-key"]).toBeUndefined();
    }
    for (const h of [anthropic, anthropicList]) {
      expect(h!["x-api-key"]).toBe(KEY);
      expect(h!["anthropic-version"]).toBe("2023-06-01");
      expect(h!.authorization).toBeUndefined();
    }
  });

  test("a provider with no key sends no key header", async () => {
    const open = addInstanceProvider(db, cfg, { name: "open", baseUrl: fake.url, api: "openai-chat" }).id;
    await ask(db, cfg, "alice", { choice: { providerId: open, model: "m", level: null }, messages: hello });
    expect(fake.requests.at(-1)!.headers.authorization).toBeUndefined();
  });

  test("Anthropic, a level: adaptive thinking, the level as output_config.effort, max_tokens 32768", async () => {
    for (const level of ["low", "medium", "high"] as const) {
      await ask(db, cfg, "alice", { choice: choice("anthropic", level), messages: hello });
      expect(lastBody()).toEqual({
        model: "the-model",
        messages: [{ role: "user", content: "Say hello" }],
        stream: false,
        max_tokens: 32768,
        thinking: { type: "adaptive" },
        output_config: { effort: level },
      });
    }
  });

  test("Anthropic, no level: neither thinking nor output_config, max_tokens 8192", async () => {
    await ask(db, cfg, "alice", { choice: choice("anthropic", null), messages: hello });
    expect(lastBody()).toEqual({ model: "the-model", messages: [{ role: "user", content: "Say hello" }], stream: false, max_tokens: 8192 });
  });

  test("Chat levels: reasoning_effort is the level; none leaves it out", async () => {
    for (const level of ["low", "medium", "high"] as const) {
      await ask(db, cfg, "alice", { choice: choice("openai-chat", level), messages: hello });
      expect(lastBody().reasoning_effort).toBe(level);
    }
    await ask(db, cfg, "alice", { choice: choice("openai-chat", null), messages: hello });
    expect("reasoning_effort" in lastBody()).toBe(false);
  });

  test("Responses levels: reasoning.effort is the level; none leaves it out", async () => {
    await ask(db, cfg, "alice", { choice: choice("openai-responses", "medium"), messages: hello });
    expect(lastBody().reasoning).toEqual({ effort: "medium" });
    expect(lastBody().store).toBe(false);
    await ask(db, cfg, "alice", { choice: choice("openai-responses", null), messages: hello });
    expect("reasoning" in lastBody()).toBe(false);
  });

  test("no request on any style, at any level, carries off, budget_tokens or enabled", async () => {
    for (const api of STYLES) {
      for (const level of [null, "low", "medium", "high"] as const) {
        await ask(db, cfg, "alice", { choice: choice(api, level), messages: hello });
        await ask(db, cfg, "alice", { choice: choice(api, level), messages: hello, onText: () => {} });
      }
    }
    expect(fake.requests).toHaveLength(STYLES.length * 8);
    for (const req of fake.requests) {
      const body = JSON.stringify(req.body);
      expect(body).not.toContain('"off"');
      expect(body).not.toContain("budget_tokens");
      expect(body).not.toContain('"enabled"');
    }
  });

  test("off is not a level", async () => {
    await refused(ask(db, cfg, "alice", { choice: choice("anthropic", "off" as Level), messages: hello }), "bad_request");
    expect(fake.requests).toEqual([]);
  });

  const withImage: AskMessage[] = [
    { role: "system", text: "Be brief." },
    { role: "user", text: "What is this?", images: [{ mediaType: "image/png", base64: "iVBORw0KGgo=" }] },
    { role: "assistant", text: "A picture." },
    { role: "user", text: "Sure?" },
  ];

  test("Chat: roles as given, images as image_url data URLs", async () => {
    await ask(db, cfg, "alice", { choice: choice("openai-chat"), messages: withImage });
    expect(lastBody().messages).toEqual([
      { role: "system", content: "Be brief." },
      { role: "user", content: [{ type: "text", text: "What is this?" }, { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } }] },
      { role: "assistant", content: "A picture." },
      { role: "user", content: "Sure?" },
    ]);
  });

  test("Responses: input items, images as input_image", async () => {
    await ask(db, cfg, "alice", { choice: choice("openai-responses"), messages: withImage });
    expect(lastBody().input).toEqual([
      { role: "system", content: "Be brief." },
      { role: "user", content: [{ type: "input_text", text: "What is this?" }, { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=" }] },
      { role: "assistant", content: "A picture." },
      { role: "user", content: "Sure?" },
    ]);
  });

  test("Anthropic: system apart, images as a base64 image source", async () => {
    await ask(db, cfg, "alice", { choice: choice("anthropic"), messages: withImage });
    expect(lastBody().system).toBe("Be brief.");
    expect(lastBody().messages).toEqual([
      { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }, { type: "text", text: "What is this?" }] },
      { role: "assistant", content: "A picture." },
      { role: "user", content: "Sure?" },
    ]);
  });
});

describe("a provider that is down, slow or answers something else (RF1)", () => {
  const seeded = (api: ApiStyle) => {
    setDiscovered(db, ids[api], ["old-model"], new Date("2026-01-01T00:00:00Z"));
    return () => providersFor(db, "alice").find((p) => p.id === ids[api])!;
  };

  test("slow discovery is a provider_timeout within the time limit, and nothing stored changes", async () => {
    TIMEOUTS.discoveryMs = SHORT_MS;
    const stored = seeded("openai-chat");
    fake.setMode("slow");
    const started = Date.now();
    const err = await refused(discover(db, cfg, ids["openai-chat"]), "provider_timeout");
    expect(Date.now() - started).toBeLessThan(SHORT_MS + 2000);
    expect(err.message).toContain("fake-openai-chat");
    expect(stored()).toMatchObject({ models: ["old-model"], discoveredAt: "2026-01-01T00:00:00.000Z" });
  });

  test("a web page instead of a model list is a provider_error naming the provider, and nothing stored changes", async () => {
    for (const api of STYLES) {
      const stored = seeded(api);
      fake.setMode("html");
      const err = await refused(discover(db, cfg, ids[api]), "provider_error");
      expect(err.message).toContain(`fake-${api}`);
      expect(err.message).toContain("text/html");
      expect(stored()).toMatchObject({ models: ["old-model"], discoveredAt: "2026-01-01T00:00:00.000Z" });
    }
  });

  test("a provider that cannot be reached is a provider_error naming it", async () => {
    const down = addInstanceProvider(db, cfg, { name: "down", baseUrl: "http://127.0.0.1:1", api: "openai-chat" }).id;
    const err = await refused(discover(db, cfg, down), "provider_error");
    expect(err.message).toContain("down");
    expect(providersFor(db, "alice").find((p) => p.id === down)!.discoveredAt).toBeNull();
  });

  test("a redirect is not followed", async () => {
    fake.setMode("redirect");
    await refused(discover(db, cfg, ids.anthropic), "provider_error");
    expect(fake.requests.map((r) => r.path)).toEqual(["/v1/models"]);
  });

  test("a provider's failure never carries its address, which only an admin is shown", async () => {
    fake.setMode("redirect");
    for (const api of STYLES) {
      for (const work of [() => discover(db, cfg, ids[api]), () => ask(db, cfg, "alice", { choice: choice(api), messages: hello })]) {
        const err = await refused(work(), "provider_error");
        expect(err.message).toContain(`fake-${api}`);
        expect(err.message).not.toContain(fake.url);
        expect(err.message).not.toContain(new URL(fake.url).host);
      }
    }
  });

  test("a Chat answer whose message is null is a provider_error naming the provider, not a fault of ours", async () => {
    fake.setMode("null-message");
    const err = await refused(ask(db, cfg, "alice", { choice: choice("openai-chat"), messages: hello }), "provider_error");
    expect(err.message).toContain("fake-openai-chat");
  });

  test("a slow ask, streamed or not, is a provider_timeout within the time limit", async () => {
    TIMEOUTS.askMs = SHORT_MS;
    fake.setMode("slow");
    for (const api of STYLES) {
      const started = Date.now();
      await refused(ask(db, cfg, "alice", { choice: choice(api), messages: hello }), "provider_timeout");
      await refused(ask(db, cfg, "alice", { choice: choice(api), messages: hello, onText: () => {} }), "provider_timeout");
      expect(Date.now() - started).toBeLessThan(2 * SHORT_MS + 2000);
    }
  });

  test("a stream that goes quiet halfway is a provider_timeout too", async () => {
    TIMEOUTS.askMs = SHORT_MS;
    fake.setMode("drip");
    const seen: string[] = [];
    await refused(ask(db, cfg, "alice", { choice: choice("anthropic"), messages: hello, onText: (whole) => seen.push(whole) }), "provider_timeout");
    expect(seen).toEqual(["Hel"]);
  });

  test("JSON of the wrong shape is a provider_error naming the provider, asking and listing", async () => {
    fake.setMode("garbage");
    for (const api of STYLES) {
      for (const work of [() => ask(db, cfg, "alice", { choice: choice(api), messages: hello }), () => discover(db, cfg, ids[api])]) {
        expect((await refused(work(), "provider_error")).message).toContain(`fake-${api}`);
      }
    }
  });

  test("a web page instead of an answer is a provider_error naming the provider, streamed or not", async () => {
    fake.setMode("html");
    for (const api of STYLES) {
      for (const onText of [undefined, () => {}]) {
        const err = await refused(ask(db, cfg, "alice", { choice: choice(api), messages: hello, onText }), "provider_error");
        expect(err.message).toContain(`fake-${api}`);
      }
    }
  });

  test("testRole has its own time limit", async () => {
    TIMEOUTS.testMs = SHORT_MS;
    setChoice(db, "alice", "default", choice("openai-chat"));
    fake.setMode("slow");
    await refused(testRole(db, cfg, "alice", "default"), "provider_timeout");
  });
});

describe("a provider error that repeats the key (RF3)", () => {
  test("the key is redacted from the error, in the bearer form and alone, asking and listing", async () => {
    fake.setMode("error-echo");
    for (const api of STYLES) {
      for (const work of [() => ask(db, cfg, "alice", { choice: choice(api), messages: hello }), () => discover(db, cfg, ids[api])]) {
        const err = await refused(work(), "provider_error");
        expect(err.message).toContain(`fake-${api}`);
        expect(err.message).toContain("401");
        expect(err.message).toContain("[redacted]");
        expect(err.message).not.toContain(KEY);
        expect(err.message).not.toContain(KEY.slice(0, 12));
      }
    }
  });

  test("a long provider body is cut short in the message", async () => {
    fake.setMode("long-error");
    const err = await refused(ask(db, cfg, "alice", { choice: choice("openai-chat"), messages: hello }), "provider_error");
    expect(err.message.startsWith("fake-openai-chat: answered HTTP 500: eeee")).toBe(true);
    expect(err.message.endsWith("e...")).toBe(true);
    expect(err.message.length).toBe("fake-openai-chat: ".length + 500 + "...".length);
    expect(LONG_ERROR.length).toBeGreaterThan(500);
  });

  test("a key longer than the part of the body that is read is still taken out where the read cuts it", async () => {
    const key = "x".repeat(10_000); // the echoed body is cut at 8 KiB, partway into this
    const huge = addInstanceProvider(db, cfg, { name: "huge", baseUrl: fake.url, api: "openai-chat", key }).id;
    fake.setMode("error-echo");
    const err = await refused(ask(db, cfg, "alice", { choice: { providerId: huge, model: "m", level: null }, messages: hello }), "provider_error");
    expect(err.message).toContain("Bearer [redacted]");
    expect(err.message).not.toContain("xxxx");
  });

  test("only the start of an error body is read", async () => {
    expect(await bodyExcerpt(new Response("a".repeat(100_000)))).toBe("a".repeat(8192));
    expect(await bodyExcerpt(new Response("short"))).toBe("short");
  });
});

describe("a provider that never stops sending", () => {
  // Bounded in time: without the size limit these would read until the time limit, holding all of it.
  const BOUND_MS = 4000;
  const stopped = async () => {
    const deadline = Date.now() + BOUND_MS;
    while (fake.hungUp() === 0 && Date.now() < deadline) await Bun.sleep(10);
    return fake.hungUp() > 0;
  };

  for (const api of STYLES) {
    for (const [what, work] of [
      ["discovery", () => discover(db, cfg, ids[api])],
      ["a whole answer", () => ask(db, cfg, "alice", { choice: choice(api), messages: hello })],
      ["a streamed answer that is one endless event", () => ask(db, cfg, "alice", { choice: choice(api), messages: hello, onText: () => {} })],
    ] as const) {
      test(`${api}: ${what} stops at 16 MiB with a provider_error naming the provider, and the request is dropped`, async () => {
        Object.assign(TIMEOUTS, { discoveryMs: BOUND_MS, askMs: BOUND_MS });
        fake.setMode("endless");
        const started = Date.now();
        const err = await refused(work(), "provider_error");
        expect(Date.now() - started).toBeLessThan(BOUND_MS);
        expect(err.message).toContain(`fake-${api}`);
        expect(err.message).toContain("16 MiB");
        expect(await stopped()).toBe(true);
      });
    }

    test(`${api}: a streamed answer whose text never ends stops at the limit too, before the caller is handed more`, async () => {
      LIMITS.replyMiB = 1 / 1024; // 1 KiB, which the answer reaches three characters at a time
      TIMEOUTS.askMs = BOUND_MS;
      fake.setMode("endless-text");
      const seen: string[] = [];
      const err = await refused(ask(db, cfg, "alice", { choice: choice(api), messages: hello, onText: (whole) => seen.push(whole) }), "provider_error");
      expect(err.message).toContain(`fake-${api}`);
      expect(seen.at(-1)!.length).toBeLessThanOrEqual(1024);
      expect(await stopped()).toBe(true);
    });
  }

  // Never meets the limit: only the start of an error body is read, and the request is dropped all the same.
  test("an error status whose body never ends is a provider_error with the start of the body, and the request is dropped", async () => {
    TIMEOUTS.askMs = BOUND_MS;
    fake.setMode("endless-error");
    const started = Date.now();
    const err = await refused(ask(db, cfg, "alice", { choice: choice("openai-chat"), messages: hello }), "provider_error");
    expect(Date.now() - started).toBeLessThan(BOUND_MS);
    expect(err.message.startsWith("fake-openai-chat: answered HTTP 500: aaaa")).toBe(true);
    expect(await stopped()).toBe(true);
  });
});

describe("reading a stream", () => {
  const sse = (parts: string[]) => {
    let next = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (next < parts.length) controller.enqueue(new TextEncoder().encode(parts[next++]));
        else controller.close();
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  };
  const all = async (res: Response) => {
    const seen: unknown[] = [];
    for await (const data of events(res)) seen.push(data);
    return seen;
  };

  test("a \\r\\n cut between two chunks is one line end", async () => {
    expect(await all(sse(['data: {"n":1}\r', "\n\r", '\ndata: {"n":', '2}\r\n\r\n']))).toEqual([{ n: 1 }, { n: 2 }]);
  });

  test("a stream longer than the limit, of small events, is read to its end", async () => {
    LIMITS.replyMiB = 1 / 1024; // 1 KiB; the stream is about 20 KiB
    const seen = await all(sse(Array.from({ length: 1000 }, (_, n) => `data: {"n":${n}}\n\n`)));
    expect(seen).toHaveLength(1000);
  });

  test("one event whose data lines together pass the limit is the provider's failure", async () => {
    LIMITS.replyMiB = 1 / 1024;
    const err = await all(sse(Array.from({ length: 100 }, () => `data: ${"a".repeat(20)}\n`))).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderFailure);
    expect((err as Error).message).toContain("MiB in one reply");
  });
});

describe("cancelling", () => {
  test("the caller's signal stops the stream and comes back as ClientGoneError, not a provider error", async () => {
    fake.setMode("drip");
    const cancel = new AbortController();
    const seen: string[] = [];
    const started = Date.now();
    const work = ask(db, cfg, "alice", {
      choice: choice("openai-chat"),
      messages: hello,
      signal: cancel.signal,
      onText: (whole) => {
        seen.push(whole);
        cancel.abort();
      },
    });
    const err = await work.then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ClientGoneError);
    expect(err).not.toBeInstanceOf(ModelError);
    expect(seen).toEqual(["Hel"]);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  // Only a provider's failure becomes a ModelError. Here the injected fetch is broken (it resolves to
  // nothing at all): that is a bug on this side, and it must surface as itself.
  test("an error that is not the provider's comes back as it is, not as a provider_error", async () => {
    const broken = Object.assign(async () => undefined as unknown as Response, { preconnect: fetch.preconnect }) as typeof fetch;
    for (const work of [() => ask(db, cfg, "alice", { choice: choice("openai-chat"), messages: hello }, broken), () => discover(db, cfg, ids.anthropic, broken)]) {
      const err = await work().then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(TypeError);
      expect(err).not.toBeInstanceOf(ModelError);
    }
  });

  test("discover and testRole stop on the caller's signal too", async () => {
    setChoice(db, "alice", "default", choice("anthropic"));
    fake.setMode("slow");
    for (const work of [(s: AbortSignal) => discover(db, cfg, ids.anthropic, fetch, s), (s: AbortSignal) => testRole(db, cfg, "alice", "default", fetch, s)]) {
      const cancel = new AbortController();
      const pending = work(cancel.signal).then(() => null, (e: unknown) => e);
      setTimeout(() => cancel.abort(), 50);
      expect(await pending).toBeInstanceOf(ClientGoneError);
    }
  });

  test("a signal aborted before the call is ClientGoneError too", async () => {
    const err = await ask(db, cfg, "alice", { choice: choice("openai-chat"), messages: hello, signal: AbortSignal.abort() }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ClientGoneError);
  });

  test("an error thrown by onText comes back as it is", async () => {
    const mine = new Error("the reader went away");
    const err = await ask(db, cfg, "alice", { choice: choice("anthropic"), messages: hello, onText: () => { throw mine; } }).then(() => null, (e: unknown) => e);
    expect(err).toBe(mine);
  });

  // Leaving the stream early closes what the client reads from; here that refuses to close. It must not
  // replace the error that made ask leave. A body of our own, not a ReadableStream: Bun does not hand a
  // stream's refusal to cancel back to the one closing it.
  test("an error thrown by onText comes back as it is when closing the stream fails too", async () => {
    const mine = new Error("the reader went away");
    const piece = new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hel" } }] })}\n\n`);
    const refusing = async () => ({
      ok: true,
      headers: new Headers({ "content-type": "text/event-stream" }),
      body: {
        [Symbol.asyncIterator]() {
          let sent = false; // one piece, then the end: nothing here sends without waiting
          return {
            next: async () => (sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: piece })),
            return: async () => {
              throw new Error("closing refused");
            },
          };
        },
      },
    }) as unknown as Response;
    const stuck = Object.assign(refusing, { preconnect: fetch.preconnect }) as typeof fetch;
    const err = await ask(db, cfg, "alice", { choice: choice("openai-chat"), messages: hello, onText: () => { throw mine; } }, stuck).then(() => null, (e: unknown) => e);
    expect(err).toBe(mine);
  });
});

describe("whose model and whose key", () => {
  // Personal keys go to the cloud services in the catalog; this sends them to the fake instead and keeps
  // the address they were meant for.
  const meantFor: string[] = [];
  const toFake = Object.assign((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    meantFor.push(url.host);
    return fetch(`${fake.url}${url.pathname}${url.search}`, init);
  }, { preconnect: fetch.preconnect }) as typeof fetch;

  test("ask by role uses the person's resolved choice and their own key, never another person's", async () => {
    const alice = addPersonalKey(db, cfg, "alice", "anthropic", ALICE_KEY).id;
    const bob = addPersonalKey(db, cfg, "bob", "anthropic", BOB_KEY).id;
    setChoice(db, "alice", "think", { providerId: alice, model: "alice-thinker", level: "high" });
    setChoice(db, "bob", "think", { providerId: bob, model: "bob-thinker", level: null });
    meantFor.length = 0;

    const answer = await ask(db, cfg, "alice", { slot: "think", messages: hello }, toFake);
    expect(answer).toEqual({ text: "Hello", provider: "Anthropic", model: "alice-thinker", level: "high", finish: "stop" });
    const req = fake.requests.at(-1)!;
    expect(meantFor).toEqual(["api.anthropic.com"]);
    expect(req.headers["x-api-key"]).toBe(ALICE_KEY);
    expect(req.body).toMatchObject({ model: "alice-thinker", thinking: { type: "adaptive" }, output_config: { effort: "high" } });
  });

  test("a choice naming another person's provider, or none that exists, is forbidden alike and sends nothing", async () => {
    const bob = addPersonalKey(db, cfg, "bob", "anthropic", BOB_KEY).id;
    const theirs = await refused(ask(db, cfg, "alice", { choice: { providerId: bob, model: "m", level: null }, messages: hello }, toFake), "forbidden");
    const nobody = await refused(ask(db, cfg, "alice", { choice: { providerId: "no-such-id", model: "m", level: null }, messages: hello }, toFake), "forbidden");
    expect(theirs.message).toBe(nobody.message);
    expect(fake.requests).toEqual([]);
  });

  test("testRole asks the role's model for one word and reports which model answered", async () => {
    setChoice(db, "alice", "smol", choice("openai-chat", null, "small-one"));
    expect(await testRole(db, cfg, "alice", "smol")).toEqual({ text: "Hello", model: "small-one" });
    expect(lastBody()).toMatchObject({ model: "small-one", stream: false, messages: [{ role: "user", content: "Reply with the single word: ready" }] });
  });

  test("no model for the role is no_model, and nothing is sent", async () => {
    await refused(ask(db, cfg, "alice", { slot: "vision", messages: hello }), "no_model");
    expect(fake.requests).toEqual([]);
  });
});

describe("what ask refuses before sending anything", () => {
  const cases: [string, Parameters<typeof ask>[3]][] = [
    ["neither a role nor a choice", { messages: hello }],
    ["both a role and a choice", { slot: "default", choice: { providerId: "x", model: "m", level: null }, messages: hello }],
    ["no messages", { slot: "default", messages: [] }],
    ["a message with an unknown role", { slot: "default", messages: [{ role: "tool" as "user", text: "hi" }] }],
    ["an image on an assistant message", { slot: "default", messages: [{ role: "assistant", text: "hi", images: [{ mediaType: "image/png", base64: "AAAA" }] }] }],
    ["an image that is not an image", { slot: "default", messages: [{ role: "user", text: "hi", images: [{ mediaType: "text/html", base64: "AAAA" }] }] }],
    ["an image that is not base64", { slot: "default", messages: [{ role: "user", text: "hi", images: [{ mediaType: "image/png", base64: "not base64!" }] }] }],
  ];
  test("no person, even with a choice of the instance's provider", async () => {
    await refused(ask(db, cfg, "", { choice: choice("openai-chat"), messages: hello }), "bad_request");
    expect(fake.requests).toEqual([]);
  });

  for (const [what, input] of cases) {
    test(what, async () => {
      setChoice(db, "alice", "default", choice("openai-chat"));
      await refused(ask(db, cfg, "alice", input), "bad_request");
      expect(fake.requests).toEqual([]);
    });
  }
});

describe("who may refresh a provider's models", () => {
  test("an admin refreshes an instance provider; a member is forbidden and the provider is not asked", async () => {
    expect(await refreshModels(db, cfg, "alice", true, ids["openai-chat"])).toEqual(MODEL_IDS);
    fake.reset();
    await refused(refreshModels(db, cfg, "bob", false, ids["openai-chat"]), "forbidden");
    expect(fake.requests).toEqual([]);
  });

  test("only the owner refreshes a personal key; another person, an admin included, gets the answer for an id that is not there", async () => {
    const own = addPersonalKey(db, cfg, "bob", "openai", BOB_KEY).id;
    db.query("UPDATE model_providers SET base_url = ? WHERE id = ?").run(fake.url, own);
    expect(await refreshModels(db, cfg, "bob", false, own)).toEqual(MODEL_IDS);
    const missing = await refused(refreshModels(db, cfg, "alice", true, "nope"), "forbidden");
    const foreign = await refused(refreshModels(db, cfg, "alice", true, own), "forbidden");
    expect(foreign.message).toBe(missing.message);
  });
});

describe("saving then discovering once", () => {
  test("a key that cannot be read is reported, not thrown, and the save stands", async () => {
    const other = { modelSecret: new TextEncoder().encode("z".repeat(32)) };
    const sealed = addInstanceProvider(db, cfg, { name: "sealed", baseUrl: fake.url, api: "openai-chat", key: KEY });
    const again = await saveThenDiscover(db, other, () => sealed);
    expect(again.discoveryError).toBeString();
    expect(again.provider.name).toBe("sealed");
  });

  const save = () => addInstanceProvider(db, cfg, { name: "extra", baseUrl: fake.url, api: "openai-chat", key: KEY });

  test("a provider that answers is saved with its models, asked once", async () => {
    fake.reset();
    const saved = await saveThenDiscover(db, cfg, save);
    expect(saved.discoveryError).toBeUndefined();
    expect(saved.provider.models).toEqual(MODEL_IDS);
    expect(fake.requests).toHaveLength(1);
  });

  test("a provider that fails is saved all the same, with the reason", async () => {
    fake.setMode("html");
    const saved = await saveThenDiscover(db, cfg, save);
    expect(saved.discoveryError).toContain("extra");
    expect(saved.provider).toMatchObject({ name: "extra", models: [] });
    expect(providersFor(db, "alice").some((p) => p.name === "extra")).toBe(true);
  });

  test("a save that is refused asks nobody", async () => {
    fake.reset();
    await refused(saveThenDiscover(db, cfg, () => addInstanceProvider(db, cfg, { name: "bad name", baseUrl: fake.url, api: "openai-chat" })), "bad_request");
    expect(fake.requests).toEqual([]);
  });
});
