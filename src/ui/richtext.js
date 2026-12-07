// Comment text as light Markdown, built from DOM nodes only: text in, a DocumentFragment out. The whole
// set: `code`, **bold**, _italic_, ~~struck~~, lines starting "- " or "1. " as lists, ``` fences, lines
// starting "> " as quotes, and blank lines between paragraphs. It makes p, code, pre, strong, em, s, ul,
// ol, li and blockquote, none with an attribute; everything else shows as typed, as text. A line break
// inside a paragraph stays a "\n" in its text (the panel shows white space as typed).
//
// One pass over the lines, and one over each block's text with a stack of marks that may open, so every
// input takes linear time: an answer can be 65,536 bytes, whatever it holds. No tree is ever deep: blocks
// never nest (a quote or a list item holds inline text only, so "> > a" is a quote of "> a"), and marks
// nest at most MAX_MARK_DEPTH deep, a mark past that showing as typed. The deepest element is then a code
// span in the eighth mark of a list item, eleven levels down.

const MARK_ELEMENTS = { "**": "strong", _: "em", "~~": "s" };
const MAX_MARK_DEPTH = 8;
const FENCE = "```";

// Before the start or past the end counts as white space, so a mark there cannot face it.
const isSpace = (ch) => ch === undefined || /\s/.test(ch);
const isWordChar = (ch) => ch !== undefined && /[\p{L}\p{N}_]/u.test(ch);

// A list item's kind and text, or null: "- " makes a ul's, digits then ". " an ol's.
function itemOf(line) {
  if (line.startsWith("- ")) return { kind: "ul", text: line.slice(2) };
  let i = 0;
  while (i < line.length && line[i] >= "0" && line[i] <= "9") i++;
  return i > 0 && line.startsWith(". ", i) ? { kind: "ol", text: line.slice(i + 2) } : null;
}

const quoteOf = (line) => (line.startsWith("> ") ? line.slice(2) : null);
const isBlank = (line) => line.trim() === "";
// A line that starts a block of its own, and so ends a paragraph.
const startsBlock = (line) => isBlank(line) || line.startsWith(FENCE) || quoteOf(line) !== null || itemOf(line) !== null;

// The inline text of a block as tokens: plain text, a code span, or a mark ("**", "_", "~~") that may open
// or close, with where it stands judged from the characters around it. `_` counts only at word edges.
function tokensOf(text) {
  const tokens = [];
  let plainFrom = 0;
  const plainTo = (i) => {
    if (i > plainFrom) tokens.push({ text: text.slice(plainFrom, i) });
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "`") {
      // A code span runs to the next backtick. With none after it, no later backtick has one either, so
      // the search past the end happens once; an empty span ("``") shows as typed.
      const end = text.indexOf("`", i + 1);
      if (end > i + 1) {
        plainTo(i);
        tokens.push({ code: text.slice(i + 1, end) });
        i = end + 1;
        plainFrom = i;
      } else {
        i = end === i + 1 ? i + 2 : i + 1;
      }
      continue;
    }
    const mark = ch === "_" ? "_" : (ch === "*" || ch === "~") && text[i + 1] === ch ? ch + ch : null;
    if (mark === null) {
      i++;
      continue;
    }
    const before = text[i - 1];
    const after = text[i + mark.length];
    plainTo(i);
    tokens.push({
      mark,
      // A mark opens against the text after it and closes against the text before it; `_` also needs no
      // letter, digit or _ on its other side.
      canOpen: !isSpace(after) && (mark !== "_" || !isWordChar(before)),
      canClose: !isSpace(before) && (mark !== "_" || !isWordChar(after)),
    });
    i += mark.length;
    plainFrom = i;
  }
  plainTo(text.length);
  return tokens;
}

// Pairs each closing mark with the nearest opening one of its kind, as a stack: opening marks above that
// one are left as typed, so the pairs nest. A pair with nothing between shows as typed too. Each mark goes
// on the stack at most once and off it at most once. An opening mark learns its closing one's index.
function pairMarks(tokens) {
  const stack = [];
  const waiting = { "**": 0, _: 0, "~~": 0 }; // opening marks of each kind on the stack
  tokens.forEach((token, t) => {
    if (token.mark === undefined) return;
    if (token.canClose && waiting[token.mark] > 0) {
      let opener;
      do {
        opener = stack.pop();
        waiting[tokens[opener].mark]--;
      } while (tokens[opener].mark !== token.mark);
      if (opener < t - 1) {
        tokens[opener].closedAt = t;
        token.closes = true;
        return;
      }
    }
    if (token.canOpen) {
      stack.push(t);
      waiting[token.mark]++;
    }
  });
}

// Appends `text`'s inline content to `parent`: code spans and paired marks as elements, the rest as text.
// A pair that would stand deeper than MAX_MARK_DEPTH shows as typed, and so does every pair inside it.
function appendInline(parent, text, doc) {
  const tokens = tokensOf(text);
  pairMarks(tokens);
  const parents = [parent];
  const asTyped = new Set(); // closing marks whose opening one was too deep
  let pending = [];
  const flush = () => {
    if (pending.length > 0) parents.at(-1).append(doc.createTextNode(pending.join("")));
    pending = [];
  };
  tokens.forEach((token, t) => {
    if (token.closedAt !== undefined && parents.length > MAX_MARK_DEPTH) asTyped.add(token.closedAt);
    if (token.text !== undefined) {
      pending.push(token.text);
    } else if (token.code !== undefined) {
      flush();
      const code = doc.createElement("code");
      code.textContent = token.code;
      parents.at(-1).append(code);
    } else if (token.closedAt !== undefined && !asTyped.has(token.closedAt)) {
      flush();
      const element = doc.createElement(MARK_ELEMENTS[token.mark]);
      parents.at(-1).append(element);
      parents.push(element);
    } else if (token.closes && !asTyped.has(t)) {
      flush();
      parents.pop();
    } else {
      pending.push(token.mark);
    }
  });
  flush();
}

function block(doc, tag, text) {
  const element = doc.createElement(tag);
  appendInline(element, text, doc);
  return element;
}

export function richText(text, doc = document) {
  const fragment = doc.createDocumentFragment();
  const lines = String(text).split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith(FENCE)) {
      // Everything up to the closing fence, or to the end when it is never closed, as typed; the word
      // after the opening fence is not shown.
      const code = [];
      for (i++; i < lines.length && !lines[i].startsWith(FENCE); i++) code.push(lines[i]);
      i++;
      const pre = doc.createElement("pre");
      const inner = doc.createElement("code");
      inner.textContent = code.join("\n");
      pre.append(inner);
      fragment.append(pre);
    } else if (isBlank(line)) {
      i++;
    } else if (quoteOf(line) !== null) {
      const quoted = [];
      for (; i < lines.length && quoteOf(lines[i]) !== null; i++) quoted.push(quoteOf(lines[i]));
      fragment.append(block(doc, "blockquote", quoted.join("\n")));
    } else if (itemOf(line) !== null) {
      const { kind } = itemOf(line);
      const list = doc.createElement(kind);
      for (let item = itemOf(line); item?.kind === kind; item = itemOf(lines[i] ?? "")) {
        list.append(block(doc, "li", item.text));
        i++;
      }
      fragment.append(list);
    } else {
      const paragraph = [line];
      for (i++; i < lines.length && !startsBlock(lines[i]); i++) paragraph.push(lines[i]);
      fragment.append(block(doc, "p", paragraph.join("\n")));
    }
  }
  return fragment;
}
