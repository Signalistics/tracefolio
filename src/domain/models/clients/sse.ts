// Domain rule: reading a server-sent event stream, the one line parser the three API clients share.
import { bodyText, connectionFailed, ProviderFailure, typeOf } from "./wire";

const DATA = /^data: ?/;

function parsed(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    throw new ProviderFailure(`sent an event that is not JSON: ${data}`);
  }
}

// The stream's chunks, a cut connection being the provider's failure. Leaving early cancels the stream.
async function* chunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  try {
    for await (const chunk of body) yield chunk;
  } catch (err) {
    throw connectionFailed(err);
  }
}

// The data of each event, as JSON, until the stream ends or sends [DONE]. Every style puts the event's
// kind in the data (`type`, or `choices`), so `event:` lines are not needed and are passed over, as are
// comments and ids.
export async function* events(res: Response): AsyncGenerator<unknown> {
  if (!typeOf(res).includes("text/event-stream")) throw new ProviderFailure(`did not stream: it answered ${typeOf(res)}: ${await bodyText(res)}`);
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
  for await (const chunk of chunks(res.body)) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop()!;
    for (const line of lines) if (yield* feed(line)) return;
  }
  for (const line of [buffer, ""]) if (yield* feed(line)) return; // a stream may end without a last blank line
}
