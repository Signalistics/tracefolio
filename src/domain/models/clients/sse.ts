// Domain rule: reading a server-sent event stream, the one line parser the three API clients share, and
// what a stream that stops early is. Each client knows its own last event and says so with cutOff()
// when the stream ends without it.
import { bodyExcerpt, connectionFailed, ProviderFailure, replyLimit, tooMuch, typeOf } from "./wire";

// Yielded once when the stream sends [DONE], the Chat style's end mark.
export const DONE = Symbol("[DONE]");

export const cutOff = (): ProviderFailure => new ProviderFailure("the answer was cut off: the stream ended before it finished");

const DATA = /^data: ?/;

function parsed(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    throw new ProviderFailure(`sent an event that is not JSON: ${data}`);
  }
}

// The stream's chunks, a cut connection being the provider's failure. Leaving early stops the reading;
// the request itself is dropped when ask.ts aborts its signal.
async function* chunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  try {
    for await (const chunk of body) yield chunk;
  } catch (err) {
    throw connectionFailed(err);
  }
}

// The data of each event, as JSON, until the stream ends or sends [DONE] (yielded as DONE). Every style puts the event's
// kind in the data (`type`, or `choices`), so `event:` lines are not needed and are passed over, as are
// comments and ids. What one event holds (its data lines and the line not yet ended) may not be longer
// than a reply may be; the stream as a whole, made of small events, has no such limit.
export async function* events(res: Response): AsyncGenerator<unknown> {
  if (!typeOf(res).includes("text/event-stream")) throw new ProviderFailure(`did not stream: it answered ${typeOf(res)}: ${await bodyExcerpt(res)}`);
  if (res.body === null) return;
  let data: string[] = [];
  let held = 0; // characters in data
  // One line of the stream; a blank line ends an event. Returns true at [DONE].
  const feed = function* (line: string): Generator<unknown, boolean> {
    if (line !== "") {
      if (DATA.test(line)) {
        const value = line.replace(DATA, "");
        data.push(value);
        held += value.length;
      }
      return false;
    }
    const text = data.join("\n");
    data = [];
    held = 0;
    if (text === "[DONE]") {
      yield DONE;
      return true;
    }
    if (text !== "") yield parsed(text);
    return false;
  };
  const decoder = new TextDecoder();
  let rest = ""; // the line not yet ended
  for await (const chunk of chunks(res.body)) {
    // Line ends are looked for only in what has just arrived, so a long line costs time in proportion
    // to its length. A \r\n cut between two chunks leaves its \r at the end of the line, taken off here.
    const text = decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
      const line = rest + text.slice(start, end);
      rest = "";
      start = end + 1;
      if (yield* feed(line.endsWith("\r") ? line.slice(0, -1) : line)) return;
    }
    rest += text.slice(start);
    if (rest.length + held > replyLimit()) throw tooMuch();
  }
  for (const line of [rest, ""]) if (yield* feed(line)) return; // a stream may end without a last blank line
}
