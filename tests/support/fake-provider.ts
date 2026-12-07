// Test support: a model provider on this machine that speaks all three API styles. It answers the model
// lists and the three ask paths with canned JSON or a server-sent event stream (cut into small pieces, so
// a reader has to put lines back together), records every request, and can misbehave on demand:
//   slow        never answers (until the client gives up)
//   html        200 with a web page, as a login wall or a wrong address would
//   error-echo  401 whose body repeats the key the request carried, as some gateways do
//   drip        streams up to the first piece of text, then goes quiet (for cancelling mid-stream)
//   redirect    302 elsewhere
//   garbage     200 JSON of the wrong shape, to every path
//   odd-list    a model list holding entries that are not usable model ids among the good ones
//   long-error  500 with a long body that holds no key
//   cut         streams up to the last piece of text, then ends cleanly without the style's end mark
//   no-done     a Chat stream without [DONE] (its finish_reason still says it finished)
//   done-only   a Chat stream without a finish_reason ([DONE] still says it finished)
//   fails-midway the stream's end mark is replaced by the style's error (or, for Responses, incomplete
//               for a reason other than the token limit); not streamed, only Responses answers it
//               (status incomplete for that reason), the other styles answer as in normal
//   length      the answer "Hel", then the style's token-limit mark in place of its end (streamed or not)
//   bold        streams the answer "**Hello**" (as "**Hel" and "lo**"), for a reader that shows Markdown
//   parts       a Chat answer whose content is a list of parts: text parts and a thinking part, as some
//               services send when the model reasons
//   null-message a Chat answer whose message is null
//   endless     200 to every request, a JSON body (or, for a streamed ask, one event line) that never ends
//   endless-text a stream that repeats its first piece of text without end
//   endless-error 500 to every request, with a body that never ends
// Every stream and every model answer carries reasoning text that must never come back as the answer.
export type FakeMode =
  | "normal" | "slow" | "html" | "error-echo" | "drip" | "redirect" | "garbage" | "odd-list" | "long-error" | "cut" | "no-done" | "done-only" | "fails-midway" | "length" | "bold" | "parts" | "null-message" | "endless" | "endless-text" | "endless-error" | "custom";
export const LONG_ERROR = "e".repeat(5000);
export type Recorded = { method: string; path: string; query: string; headers: Record<string, string>; body: any };

export const THINKING = "thinking hard";
export const MODEL_IDS = ["model-one", "model-two"];

const event = (data: unknown, name?: string) => `${name === undefined ? "" : `event: ${name}\n`}data: ${JSON.stringify(data)}\n\n`;

const STREAMS: Record<string, string[]> = {
  "/chat/completions": [
    event({ choices: [{ delta: { role: "assistant", reasoning_content: THINKING } }] }),
    event({ choices: [{ delta: { content: "Hel" } }] }),
    event({ choices: [{ delta: { content: "lo" } }] }),
    event({ choices: [{ delta: {}, finish_reason: "stop" }] }),
    "data: [DONE]\n\n",
  ],
  "/responses": [
    event({ type: "response.created" }, "response.created"),
    event({ type: "response.reasoning_summary_text.delta", delta: THINKING }, "response.reasoning_summary_text.delta"),
    event({ type: "response.output_text.delta", delta: "Hel" }, "response.output_text.delta"),
    ": a comment line, ignored\n\n",
    event({ type: "response.output_text.delta", delta: "lo" }, "response.output_text.delta"),
    event({ type: "response.completed" }, "response.completed"),
  ],
  "/v1/messages": [
    event({ type: "message_start", message: {} }, "message_start"),
    event({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }, "content_block_start"),
    event({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: THINKING } }, "content_block_delta"),
    event({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hel" } }, "content_block_delta"),
    event({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "lo" } }, "content_block_delta"),
    event({ type: "message_stop" }, "message_stop"),
  ],
};

const ANSWERS: Record<string, unknown> = {
  "/chat/completions": { choices: [{ message: { role: "assistant", content: "Hello", reasoning_content: THINKING } }] },
  "/responses": {
    output: [
      { type: "reasoning", summary: [{ type: "summary_text", text: THINKING }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "Hel" }, { type: "output_text", text: "lo" }] },
    ],
  },
  "/v1/messages": { content: [{ type: "thinking", thinking: THINKING }, { type: "text", text: "Hello" }] },
};

// A Responses answer that says it is incomplete, with the text so far.
const responsesIncomplete = (reason: string) => ({
  status: "incomplete",
  incomplete_details: { reason },
  output: [
    { type: "reasoning", summary: [{ type: "summary_text", text: THINKING }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Hel" }] },
  ],
});

// What a stream sends after its first piece of text in length, and what a whole answer is: "Hel", cut
// short by the token limit, each style in its own mark.
const LENGTH_ENDS: Record<string, string[]> = {
  "/chat/completions": [event({ choices: [{ delta: {}, finish_reason: "length" }] }), "data: [DONE]\n\n"],
  "/responses": [event({ type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } }, "response.incomplete")],
  // The usage-only message_delta after the one with the stop_reason must not undo it.
  "/v1/messages": [
    event({ type: "message_delta", delta: { stop_reason: "max_tokens" } }, "message_delta"),
    event({ type: "message_delta", usage: { output_tokens: 3 } }, "message_delta"),
    event({ type: "message_stop" }, "message_stop"),
  ],
};
const LENGTH_ANSWERS: Record<string, unknown> = {
  "/chat/completions": { choices: [{ message: { role: "assistant", content: "Hel", reasoning_content: THINKING }, finish_reason: "length" }] },
  "/responses": responsesIncomplete("max_output_tokens"),
  "/v1/messages": { stop_reason: "max_tokens", content: [{ type: "thinking", thinking: THINKING }, { type: "text", text: "Hel" }] },
};

// A Chat answer as a list of parts: the text parts are the answer, the thinking part is not.
const THINKING_PART = { type: "thinking", thinking: [{ type: "text", text: THINKING }] };
const PARTS_ANSWER = { choices: [{ message: { role: "assistant", content: [THINKING_PART, { type: "text", text: "Hel" }, { type: "text", text: "lo" }] } }] };
const PARTS_STREAM = [
  event({ choices: [{ delta: { role: "assistant", content: [THINKING_PART] } }] }),
  event({ choices: [{ delta: { content: [{ type: "text", text: "Hel" }] } }] }),
  event({ choices: [{ delta: { content: [{ type: "text", text: "lo" }] } }] }),
  event({ choices: [{ delta: {}, finish_reason: "stop" }] }),
  "data: [DONE]\n\n",
];

// What a stream sends in place of its end mark in fails-midway. Responses' is incomplete for a reason that
// is not the token limit (that one is an answer, see LENGTH_ENDS).
const FAILURES: Record<string, string> = {
  "/chat/completions": event({ error: { message: "the server went away" } }),
  "/responses": event({ type: "response.incomplete", response: { incomplete_details: { reason: "content_filter" } } }, "response.incomplete"),
  "/v1/messages": event({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, "error"),
};
const ODD_LIST = [{ id: "model-one" }, { id: "x".repeat(300) }, {}, null, { id: "" }, { id: 7 }, { id: "has space" }, { id: "tab\tin" }, { id: "model-one" }, { id: "model-two" }];

const MODEL_PATHS = new Set(["/models", "/v1/models"]);
const PIECE = 7; // bytes per chunk of a stream

// How many requests the client gave up on while this provider was still answering them.
let hungUp = 0;

// Resolves when the client goes away, so nothing is left waiting once a test is done with it.
const gone = (req: Request) => new Promise<void>((done) => req.signal.addEventListener("abort", () => {
  hungUp++;
  done();
}, { once: true }));

const ENDLESS_FILL = new TextEncoder().encode("a".repeat(64 * 1024));
// Where a body that "never ends" ends all the same: twice the most a reply may be. A reader with
// no limit of its own then gets a body that ends and its test fails, instead of the machine's memory
// filling up.
const ENDLESS_STOP = 32 * 1024 * 1024;

// A body that sends `head`, then `piece` over and over, until the client goes away or ENDLESS_STOP bytes
// have gone out. One piece per turn of the event loop: Bun takes all that a stream offers without
// waiting for the reader, so a pull that never waits fills memory (about 2 GB a second) and lets nothing
// else in the process run, the reader included.
function endless(req: Request, type: string, head: string, piece: Uint8Array = ENDLESS_FILL, status = 200): Response {
  let left = false;
  void gone(req).then(() => {
    left = true;
  });
  let next = head === "" ? piece : new TextEncoder().encode(head);
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      await new Promise<void>((turn) => setImmediate(turn));
      if (left || sent >= ENDLESS_STOP) {
        try {
          controller.close();
        } catch {
          // already closed because the client went away
        }
        return;
      }
      controller.enqueue(next);
      sent += next.length;
      next = piece;
    },
  });
  return new Response(body, { status, headers: { "content-type": type } });
}

function stream(req: Request, events: string[], hang: boolean): Response {
  const text = events.join("");
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const bytes = new TextEncoder().encode(text);
      for (let i = 0; i < bytes.length; i += PIECE) controller.enqueue(bytes.slice(i, i + PIECE));
      if (hang) await gone(req);
      try {
        controller.close();
      } catch {
        // already closed because the client went away
      }
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

export function fakeProvider() {
  const requests: Recorded[] = [];
  let mode: FakeMode = "normal";
  let customText = "Hello";
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const text = await req.text();
      const body = text === "" ? null : JSON.parse(text);
      requests.push({ method: req.method, path: url.pathname, query: url.search, headers: Object.fromEntries(req.headers), body });
      if (mode === "slow") {
        await gone(req);
        return new Response(null, { status: 504 });
      }
      if (mode === "endless-error") return endless(req, "text/plain", "", ENDLESS_FILL, 500);
      if (mode === "endless") return body?.stream === true ? endless(req, "text/event-stream", "data: ") : endless(req, "application/json", '{"data": "');
      if (mode === "html") return new Response("<html><body>Please sign in</body></html>", { headers: { "content-type": "text/html" } });
      if (mode === "long-error") return new Response(LONG_ERROR, { status: 500 });
      if (mode === "odd-list" && MODEL_PATHS.has(url.pathname)) return Response.json({ data: ODD_LIST });
      if (mode === "garbage") return Response.json({ data: "nope", choices: "nope", output: "nope", content: "nope" });
      if (mode === "redirect") return new Response(null, { status: 302, headers: { location: "/elsewhere" } });
      if (mode === "error-echo") {
        const echoed = `${req.headers.get("authorization") ?? ""} ${req.headers.get("x-api-key") ?? ""}`;
        return Response.json({ error: { message: `invalid credentials: ${echoed}` } }, { status: 401 });
      }
      if (req.method === "GET" && MODEL_PATHS.has(url.pathname)) return Response.json({ object: "list", data: MODEL_IDS.map((id) => ({ id, object: "model" })) });
      const events = STREAMS[url.pathname];
      if (req.method !== "POST" || events === undefined) return new Response("not found", { status: 404 });
      if (mode === "endless-text") return endless(req, "text/event-stream", "", new TextEncoder().encode(events.find((e) => e.includes('"Hel"'))!.repeat(512)));
      const chat = url.pathname === "/chat/completions";
      if (mode === "null-message" && chat) return Response.json({ choices: [{ message: null }] });
      if (mode === "parts" && chat) return body?.stream === true ? stream(req, PARTS_STREAM, false) : Response.json(PARTS_ANSWER);
      if (body?.stream !== true) {
        if (mode === "fails-midway" && url.pathname === "/responses") return Response.json(responsesIncomplete("content_filter"));
        return Response.json((mode === "length" ? LENGTH_ANSWERS : ANSWERS)[url.pathname]);
      }
      const firstText = events.findIndex((e) => e.includes('"Hel"'));
      if (mode === "drip") return stream(req, events.slice(0, firstText + 1), true);
      if (mode === "length") return stream(req, [...events.slice(0, firstText + 1), ...LENGTH_ENDS[url.pathname]!], false);
      if (mode === "bold") return stream(req, events.map((e) => e.replace('"Hel"', '"**Hel"').replace('"lo"', '"lo**"')), false);
      if (mode === "custom" && chat) {
        const mid = Math.max(1, Math.floor(customText.length / 2));
        return stream(req, [
          event({ choices: [{ delta: { role: "assistant", content: customText.slice(0, mid) } }] }),
          event({ choices: [{ delta: { content: customText.slice(mid) } }] }),
          event({ choices: [{ delta: {}, finish_reason: "stop" }] }),
          "data: [DONE]\n\n",
        ], false);
      }
      const lastText = events.findLastIndex((e) => e.includes('"lo"'));
      if (mode === "cut") return stream(req, events.slice(0, lastText + 1), false);
      if (mode === "no-done") return stream(req, events.filter((e) => !e.includes("[DONE]")), false);
      if (mode === "done-only") return stream(req, events.filter((e) => !e.includes("finish_reason")), false);
      if (mode === "fails-midway") return stream(req, [...events.slice(0, lastText + 1), FAILURES[url.pathname]!], false);
      return stream(req, events, false);
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    hungUp: () => hungUp,
    setMode(next: FakeMode) {
      mode = next;
    },
    setCustomText(text: string) {
      customText = text;
      mode = "custom";
    },
    reset() {
      requests.length = 0;
      mode = "normal";
      customText = "Hello";
      hungUp = 0;
    },
    stop: () => server.stop(true),
  };
}
