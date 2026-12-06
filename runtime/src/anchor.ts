// Anchors in the page: describes a clicked element or a selection as an anchor (a path, a point in the
// element's box, a quote of the text a person reads), and finds an anchor's spot again in a document
// that may have changed since. It draws nothing and sends nothing, and reads only the document it is
// handed (an element's own document for describe), so it runs in jsdom as in the page. The anchor's
// limits and label come from the comments domain (src/domain/comments/anchor.ts); none is restated here.
import { ANCHOR_LIMITS, bytes, firstChars, labelFor, type Anchor, type Quote } from "../../src/domain/comments/anchor";
import { INDEX_FILE, PAGE_PREFIX, pageAddress } from "../../src/domain/paths";

// What a person reads: no text inside UNREAD, every run of HTML white space read as one space, and
// the edges of BREAKS (the HTML block-level elements, line breaks, table rows and cells, list items)
// read as white space too, so a page whose markup is reflowed or minified still matches. A fixed list,
// not layout: the reading must be the same in jsdom as in the page.
const UNREAD = new Set(["script", "style", "noscript", "template"]);
const BREAKS = new Set([
  "address", "article", "aside", "blockquote", "details", "dialog", "dd", "div", "dl", "dt", "fieldset", "figcaption",
  "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hgroup", "hr", "li", "main", "nav", "ol",
  "p", "pre", "section", "table", "ul", "br", "tr", "td", "th",
]);
const SPACES = " \t\n\f\r";
const SPACE_RUN = new RegExp(`[${SPACES}]+`, "g");
const isSpace = (char: string): boolean => SPACES.includes(char);
const readAs = (text: string): string => text.replace(SPACE_RUN, " ");

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const breaks = (node: Node): boolean => node.nodeType === ELEMENT_NODE && BREAKS.has((node as Element).localName);

// The document's text as read, and for each of its UTF-16 units the text node and offset it was read
// from. A space standing for a run is read from the run's first character; one standing for a block's
// edge, from the character after it, so every unit, and so every range made from them, is in real text.
type Reading = { text: string; nodes: Text[]; nodeAt: number[]; offsetAt: number[] };

// One pass over the body's nodes, in document order, with no recursion (markup may be very deep).
function readingOf(doc: Document): Reading {
  const root = doc.body ?? doc.documentElement;
  const reading: Reading = { text: "", nodes: [], nodeAt: [], offsetAt: [] };
  if (root === null) return reading;
  const out: string[] = [];
  let lastWasSpace = true; // so the text never starts with a space
  let edge = false; // a block's edge passed since the last character read
  const read = (char: string, k: number, offset: number): void => {
    out.push(char);
    reading.nodeAt.push(k);
    reading.offsetAt.push(offset);
    lastWasSpace = char === " ";
  };
  let node: Node | null = root.firstChild;
  while (node !== null) {
    let into = false;
    if (node.nodeType === TEXT_NODE) {
      const raw = node.nodeValue ?? "";
      const k = reading.nodes.push(node as Text) - 1;
      for (let i = 0; i < raw.length; i++) {
        const space = isSpace(raw[i]!);
        if (!space && edge && !lastWasSpace) read(" ", k, i);
        if (!(space && lastWasSpace)) read(space ? " " : raw[i]!, k, i);
        edge = false;
      }
    } else if (node.nodeType === ELEMENT_NODE && !UNREAD.has((node as Element).localName)) {
      if (breaks(node)) edge = true;
      into = node.firstChild !== null;
    }
    if (into) {
      node = node.firstChild;
      continue;
    }
    // on to the next node in document order, passing the end of each element left
    while (node !== root && node.nextSibling === null) {
      node = node.parentNode!;
      if (node !== root && breaks(node)) edge = true;
    }
    node = node === root ? null : node.nextSibling;
  }
  if (lastWasSpace && out.length > 0) {
    // nor ends with one
    out.pop();
    reading.nodeAt.pop();
    reading.offsetAt.pop();
  }
  reading.text = out.join("");
  return reading;
}

// The last `max` characters of `text`: firstChars read from the other end.
const lastChars = (text: string, max: number): string => Array.from(firstChars(Array.from(text).reverse().join(""), max)).reverse().join("");

// The quote for the read text from `start` to `end`: trimmed, cut to its limit, with its context. A
// context window of twice the limit plus one unit holds `contextChars` whole characters on either side.
function quoteOf(text: string, start: number, end: number): Quote | undefined {
  const L = ANCHOR_LIMITS;
  if (text[start] === " ") start++;
  if (end > start && text[end - 1] === " ") end--;
  const exact = firstChars(text.slice(start, end), L.exactChars).replace(/ $/, "");
  if (exact === "") return undefined;
  end = start + exact.length;
  const window = 2 * L.contextChars + 1;
  return {
    exact,
    prefix: lastChars(text.slice(Math.max(0, start - window), start), L.contextChars),
    suffix: firstChars(text.slice(end, end + window), L.contextChars),
  };
}

// The read text that `inside` says is in a thing, given each unit's node (by its index in
// reading.nodes) and offset, as [start, end); null when there is none. Read text inside one element
// or one range is one stretch, since the reading is in document order.
function spanWhere(reading: Reading, inside: (k: number, offset: number) => boolean): [number, number] | null {
  let start = -1;
  let end = -1;
  for (let i = 0; i < reading.text.length; i++) {
    if (!inside(reading.nodeAt[i]!, reading.offsetAt[i]!)) continue;
    if (start < 0) start = i;
    end = i + 1;
  }
  return start < 0 ? null : [start, end];
}

function elementSpan(reading: Reading, el: Element): [number, number] | null {
  const held = reading.nodes.map((node) => el.contains(node));
  return spanWhere(reading, (k) => held[k]!);
}

// A unit is in the range when its node holds a boundary and the offset is on the inner side of it,
// or when its node holds neither and lies inside the range.
function rangeSpan(reading: Reading, range: Range): [number, number] | null {
  const between = new Map<number, boolean>();
  return spanWhere(reading, (k, offset) => {
    const node = reading.nodes[k]!;
    const isStart = node === range.startContainer;
    const isEnd = node === range.endContainer;
    if (isStart || isEnd) return (!isStart || offset >= range.startOffset) && (!isEnd || offset < range.endOffset);
    let inside = between.get(k);
    if (inside === undefined) between.set(k, (inside = range.intersectsNode(node)));
    return inside;
  });
}

// An id, and a tag name, that a selector can hold as written, with no escaping (jsdom has no
// CSS.escape). The parser accepts tag names such as Word's <o:p> or <foo.bar>, which a selector would
// read as something else.
const PLAIN_ID = /^[A-Za-z_][\w-]*$/;
const PLAIN_TAG = /^[A-Za-z][\w-]*$/;

// The element a node is, or is in (the root element for the document itself).
function elementOf(node: Node): Element {
  if (node.nodeType === ELEMENT_NODE) return node as Element;
  return node.parentElement ?? (node as Document).documentElement;
}

// One step of a path. The name is the element's own: lower case for every HTML element, while an SVG
// element such as foreignObject keeps its case, since a selector in lower case would not find it. An
// element whose name is not plain is counted among all its siblings instead: *:nth-child(k).
function stepOf(el: Element): { step: string; stops: boolean } {
  const doc = el.ownerDocument;
  if (el === doc.body || el === doc.documentElement) return { step: el.localName, stops: true };
  // an id step longer than a whole path would leave nothing that fits, so such an id is not used
  const byId = `#${el.id}`;
  if (PLAIN_ID.test(el.id) && bytes(byId) <= ANCHOR_LIMITS.pathBytes && doc.querySelectorAll(byId).length === 1) return { step: byId, stops: true };
  const plain = PLAIN_TAG.test(el.localName);
  let k = 1;
  for (let sib = el.previousElementSibling; sib !== null; sib = sib.previousElementSibling) {
    if (!plain || (sib.localName === el.localName && sib.namespaceURI === el.namespaceURI)) k++;
  }
  return { step: plain ? `${el.localName}:nth-of-type(${k})` : `*:nth-child(${k})`, stops: false };
}

// The path naming `el`, or, when that would pass its limit, the path of the nearest ancestor whose
// path fits (`whole` false). It stops growing at the limit, so very deep markup costs no more. The first
// step (body, the root, or an id within the limit) always fits.
function pathOf(el: Element): { element: Element; path: string; whole: boolean } {
  const chain: { element: Element; step: string }[] = [];
  for (let at: Element | null = el; at !== null; at = at.parentElement) {
    const { step, stops } = stepOf(at);
    chain.push({ element: at, step });
    if (stops) break;
  }
  let path = "";
  let named = el;
  for (let i = chain.length - 1; i >= 0; i--) {
    const { element, step } = chain[i]!;
    const longer = path === "" ? step : `${path} > ${step}`;
    if (bytes(longer) > ANCHOR_LIMITS.pathBytes) return { element: named, path, whole: false };
    path = longer;
    named = element;
  }
  return { element: el, path, whole: true };
}

// The point's place in the element's box, each held to 0..1; the middle without a point or a box.
function placeIn(el: Element, at?: { clientX: number; clientY: number }): { x: number; y: number } {
  if (at === undefined) return { x: 0.5, y: 0.5 };
  const box = el.getBoundingClientRect();
  const along = (p: number, from: number, size: number) => (size > 0 ? Math.min(1, Math.max(0, (p - from) / size)) : 0.5);
  return { x: along(at.clientX, box.left, box.width), y: along(at.clientY, box.top, box.height) };
}

// An anchor for a clicked element, or a selection, with the point clicked if there is one. Its path
// is left out when it passes its limit and there is a quote; with no quote, the nearest ancestor whose
// path fits is described instead (and the point is placed in that ancestor's box).
export function describe(target: Element | Range, at?: { clientX: number; clientY: number }): Omit<Anchor, "file"> {
  const isRange = !("localName" in target);
  const element = isRange ? elementOf(target.commonAncestorContainer) : target;
  const doc = element.ownerDocument;
  const reading = readingOf(doc);
  const span = isRange ? rangeSpan(reading, target) : elementSpan(reading, element);
  const quote = span === null ? undefined : quoteOf(reading.text, span[0], span[1]);
  const fitted = pathOf(element);
  const named = fitted.whole || quote === undefined ? fitted : undefined;
  return {
    ...(named !== undefined ? { path: named.path } : {}),
    ...placeIn(named?.element ?? element, at),
    ...(quote !== undefined ? { quote } : {}),
    label: quote !== undefined ? labelFor(quote.exact) : element.localName.toLowerCase(),
  };
}

function elementAt(doc: Document, path: string): Element | null {
  try {
    return doc.querySelector(path);
  } catch {
    return null; // a path that is no selector (an agent may send one) names nothing
  }
}

// How many characters before and after a place agree with the quote's prefix and suffix.
function agreement(text: string, at: number, length: number, quote: Quote): number {
  let n = 0;
  for (let i = 1; i <= quote.prefix.length && text[at - i] === quote.prefix[quote.prefix.length - i]; i++) n++;
  for (let i = 0; i < quote.suffix.length && text[at + length + i] === quote.suffix[i]; i++) n++;
  return n;
}

function rangeOver(doc: Document, reading: Reading, start: number, end: number): Range {
  const range = doc.createRange();
  range.setStart(reading.nodes[reading.nodeAt[start]!]!, reading.offsetAt[start]!);
  range.setEnd(reading.nodes[reading.nodeAt[end - 1]!]!, reading.offsetAt[end - 1]! + 1);
  return range;
}

export type Spot = { element: Element; range: Range | null };
// `made`: the anchor was made on the version of the page in `doc`, so a page that changed its own words
// since (a counter, a clock) has not moved the spot: there the path alone is trusted when the quote is gone.
export type FindOptions = { made?: boolean };

// A finder for `doc` as it is now: it gives each anchor's spot in the document, or null when it is not
// there any more, and reads the document's text once, the first time an anchor with a quote asks, for
// every anchor it is given after that. Make a new one once the document has changed.
// With a quote: the element the path names when it still holds the quote; otherwise the place in the
// whole text whose context agrees best with the quote's prefix and suffix (the first, when tied), in the
// smallest element holding all of it. A quote found nowhere gives null even when the path still names
// an element: its words changed, so it is not the spot; unless the anchor was made on this version
// (`made`), when the element the path names is. With no quote, the path alone.
// Each anchor: one indexOf scan of the read text for the quote, and up to prefix + suffix character
// comparisons at each place it is found.
export function finder(doc: Document): (anchor: Omit<Anchor, "label">, options?: FindOptions) => Spot | null {
  let reading: Reading | undefined;
  return (anchor, { made = false } = {}) => {
    const named = anchor.path === undefined ? null : elementAt(doc, anchor.path);
    const byPath = named === null ? null : { element: named, range: null };
    if (anchor.quote === undefined) return byPath;
    const quote = { exact: readAs(anchor.quote.exact).replace(/^ | $/g, ""), prefix: readAs(anchor.quote.prefix), suffix: readAs(anchor.quote.suffix) };
    if (quote.exact === "") return made ? byPath : null; // only white space: nothing a person reads
    reading ??= readingOf(doc);
    const { text } = reading;
    let best = -1;
    let bestScore = -1;
    let inNamed = false;
    for (let at = text.indexOf(quote.exact); at >= 0; at = text.indexOf(quote.exact, at + 1)) {
      const end = at + quote.exact.length;
      const held = named !== null && named.contains(reading.nodes[reading.nodeAt[at]!]!) && named.contains(reading.nodes[reading.nodeAt[end - 1]!]!);
      const score = agreement(text, at, quote.exact.length, quote);
      // a place in the named element beats any outside it; among equals, the better context, then the first
      if ((held && !inNamed) || (held === inNamed && score > bestScore)) {
        best = at;
        bestScore = score;
        inNamed = held;
      }
    }
    if (best < 0) return made ? byPath : null;
    const range = rangeOver(doc, reading, best, best + quote.exact.length);
    if (inNamed) return { element: named!, range };
    return { element: elementOf(range.commonAncestorContainer), range };
  };
}

// One anchor's spot in `doc` (see finder): one walk of the body building its read text.
export function locate(anchor: Omit<Anchor, "label">, doc: Document, options?: FindOptions): Spot | null {
  return finder(doc)(anchor, options);
}

// The artifact file a page at this address is (see pageAddress). The runtime runs only in pages the
// content port serves under PAGE_PREFIX from a file the version holds, so neither fallback to
// INDEX_FILE below can happen where comments run.
export function fileOf(pathname: string): string {
  if (!pathname.startsWith(PAGE_PREFIX)) return INDEX_FILE;
  return pageAddress(pathname.slice(PAGE_PREFIX.length)).file ?? INDEX_FILE;
}
