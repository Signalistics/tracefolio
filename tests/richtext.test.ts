// Comment text as light Markdown (src/ui/richtext.js), in a real jsdom document: each mark of the set
// makes its element, a fence keeps everything inside it as typed, text written to become markup (RF5)
// shows as typed, and no input takes more than linear time.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { richText } from "../src/ui/richtext.js";

const doc = new JSDOM("<!DOCTYPE html><html><head><title>t</title></head><body></body></html>").window.document;
const ALLOWED = new Set(["P", "BR", "CODE", "PRE", "STRONG", "EM", "S", "UL", "OL", "LI", "BLOCKQUOTE"]);

// The fragment's markup, as jsdom writes it (read here only, to see the tree richText built).
function markup(text: string): string {
  const holder = doc.createElement("div");
  holder.append(richText(text, doc));
  return holder.innerHTML;
}

// Every element in the fragment: its tag and how many attributes it has.
function elements(fragment: DocumentFragment): { tag: string; attributes: number }[] {
  return [...fragment.querySelectorAll("*")].map((e) => ({ tag: e.tagName, attributes: e.attributes.length }));
}

describe("the marks", () => {
  test("each mark of the set makes its element with the right text", () => {
    expect(markup("a `b` c")).toBe("<p>a <code>b</code> c</p>");
    expect(markup("a **b** c")).toBe("<p>a <strong>b</strong> c</p>");
    expect(markup("a _b_ c")).toBe("<p>a <em>b</em> c</p>");
    expect(markup("a ~~b~~ c")).toBe("<p>a <s>b</s> c</p>");
    expect(markup("- one\n- two")).toBe("<ul><li>one</li><li>two</li></ul>");
    expect(markup("1. one\n2. two\n10. ten")).toBe("<ol><li>one</li><li>two</li><li>ten</li></ol>");
    expect(markup("> quoted\n> twice")).toBe("<blockquote>quoted\ntwice</blockquote>");
    expect(markup("one\n\ntwo")).toBe("<p>one</p><p>two</p>");
    expect(markup("```\nline one\nline two\n```")).toBe("<pre><code>line one\nline two</code></pre>");
  });

  test("a line break inside a paragraph stays a line break; blocks follow one another without a blank line", () => {
    expect(markup("first line\nsecond line")).toBe("<p>first line\nsecond line</p>");
    expect(markup("Said:\n- a\n- b\nand then\n> q")).toBe("<p>Said:</p><ul><li>a</li><li>b</li></ul><p>and then</p><blockquote>q</blockquote>");
    expect(markup("- a\n1. b")).toBe("<ul><li>a</li></ul><ol><li>b</li></ol>");
  });

  test("marks sit inside one another and inside list items and quotes", () => {
    expect(markup("**bold _and italic_ and ~~struck~~**")).toBe("<p><strong>bold <em>and italic</em> and <s>struck</s></strong></p>");
    expect(markup("- **one** `two`\n- _three_")).toBe("<ul><li><strong>one</strong> <code>two</code></li><li><em>three</em></li></ul>");
    expect(markup("> a **b**")).toBe("<blockquote>a <strong>b</strong></blockquote>");
  });

  test("a fence keeps its lines and the marks inside it as typed, and does not show the word after its opening", () => {
    const fence = "```js\nconst a = **b**;\n_c_ and `d`\n- not a list\n> not a quote\n\n```";
    expect(markup(fence)).toBe("<pre><code>const a = **b**;\n_c_ and `d`\n- not a list\n&gt; not a quote\n</code></pre>");
    expect(markup("before\n```\ncode\n```\nafter")).toBe("<p>before</p><pre><code>code</code></pre><p>after</p>");
  });

  test("a fence opened and never closed runs to the end as code", () => {
    expect(markup("Here:\n```\nstill **coming")).toBe("<p>Here:</p><pre><code>still **coming</code></pre>");
  });

  test("inside `code` everything is as typed", () => {
    expect(markup("`**not bold** _nor this_`")).toBe("<p><code>**not bold** _nor this_</code></p>");
  });

  test("what the set does not hold shows as typed", () => {
    expect(markup("snake_case_name")).toBe("<p>snake_case_name</p>");
    expect(markup("a *single* star")).toBe("<p>a *single* star</p>");
    expect(markup("**opened and never closed")).toBe("<p>**opened and never closed</p>");
    expect(markup("an `unclosed tick")).toBe("<p>an `unclosed tick</p>");
    expect(markup("2 ** 3 ** 4")).toBe("<p>2 ** 3 ** 4</p>");
    expect(markup("**** and ``")).toBe("<p>**** and ``</p>");
    expect(markup("a \\**b**")).toBe("<p>a \\<strong>b</strong></p>"); // a backslash makes nothing special
    expect(markup("**a _b** c_")).toBe("<p><strong>a _b</strong> c_</p>");
    expect(markup("# heading")).toBe("<p># heading</p>");
    expect(markup("  - indented")).toBe("<p>  - indented</p>");
    expect(markup("")).toBe("");
  });

  test("no element carries an attribute", () => {
    const fragment = richText("1. **a** _b_\n- `c` ~~d~~\n> e\n\n```js\nf\n```", doc);
    expect(elements(fragment).length).toBeGreaterThan(5);
    for (const e of elements(fragment)) expect(e).toEqual({ tag: e.tag, attributes: 0 });
  });
});

// RF5: text written to become markup shows as typed.
describe("text written to become markup", () => {
  for (const input of ['<img src=x onerror=alert(1)>', "<script>alert(1)</script>", "[x](javascript:alert(1))", '<a href="https://example.com">x</a>', "# heading"]) {
    test(`${input} shows as typed`, () => {
      const fragment = richText(input, doc);
      expect(fragment.textContent).toContain(input);
      for (const e of elements(fragment)) {
        expect(ALLOWED.has(e.tag)).toBe(true);
        expect(e.attributes).toBe(0);
      }
    });
  }

  test("the sources of richtext.js, comment-cards.js and comments.js hold no way to parse markup", () => {
    for (const file of ["richtext.js", "comment-cards.js", "comments.js"]) {
      const source = readFileSync(join(import.meta.dir, "..", "src", "ui", file), "utf8");
      for (const word of ["innerHTML", "insertAdjacentHTML", "outerHTML", "DOMParser"]) expect(source.includes(word), `${word} in ${file}`).toBe(false);
    }
  });
});

// Every mark nested in the one before it, then each closed in turn: "**a _a ~~a **a … x … a** a~~ a_ a**",
// `levels` deep.
function mirrored(levels: number): string {
  const marks = ["**", "_", "~~"];
  const opens: string[] = [];
  const closes: string[] = [];
  for (let i = 0; i < levels; i++) {
    opens.push(`${marks[i % 3]}a `);
    closes.push(` a${marks[i % 3]}`);
  }
  return `${opens.join("")}x${closes.reverse().join("")}`;
}
const MIRRORED = mirrored(8_900); // about an answer's whole 65,536 bytes
const ANSWER_CHARS = 65_536;

describe("depth", () => {
  // The deepest a tree may go: a block and its item (ul > li, pre > code), eight marks inside one another,
  // and a code span in the innermost.
  const MAX_DEPTH = 11;
  const depthOf = (node: ParentNode): number => Math.max(0, ...[...node.children].map((child) => 1 + depthOf(child)));
  const hostile: [string, string][] = [
    ["marks nested in one another", MIRRORED],
    ["nested marks in a list item", `- ${MIRRORED}`],
    ["nested marks in a quote", `> ${MIRRORED}`],
    ["nested marks around a code span", mirrored(8_000).replace("x", "`code`")],
    ["quotes in quotes", "> ".repeat(ANSWER_CHARS / 2)],
    ["lists in lists", "- ".repeat(ANSWER_CHARS / 2)],
    ["numbered lists in lists", "1. ".repeat(ANSWER_CHARS / 3)],
    ["fences in quotes in lists", "- > ```".repeat(ANSWER_CHARS / 7)],
  ];
  test("the hostile inputs are an answer's size", () => {
    for (const [, input] of hostile) expect(input.length).toBeGreaterThan(ANSWER_CHARS - 8_000);
    for (const [, input] of hostile) expect(input.length).toBeLessThanOrEqual(ANSWER_CHARS);
  });
  for (const [name, input] of hostile) {
    test(`${name} make a tree at most ${MAX_DEPTH} levels deep`, () => {
      const holder = doc.createElement("div");
      holder.append(richText(input, doc));
      expect(depthOf(holder)).toBeLessThanOrEqual(MAX_DEPTH);
      expect(holder.textContent!.length > 0).toBe(true); // shown, as typed past the limit
    });
  }

  test("past eight marks inside one another, a mark shows as typed", () => {
    expect(markup(mirrored(9))).toBe(
      "<p><strong>a <em>a <s>a <strong>a <em>a <s>a <strong>a <em>a ~~a x a~~ a</em> a</strong> a</s> a</em> a</strong> a</s> a</em> a</strong></p>");
  });
});

describe("time", () => {
  // An answer can be 65,536 bytes; no input may take more than linear time. The limits leave a linear pass
  // room on a loaded machine (a long row of one mark takes a few milliseconds; text that makes ten thousand
  // elements and more takes jsdom a few microseconds an element), and are far below the seconds a pass
  // that is not linear, or a tree thousands of levels deep, takes.
  const ROW_MS = 250;
  const MANY_ELEMENTS_MS = 1_000;
  const cases: [string, string, number][] = [
    ["ten thousand *", "*".repeat(10_000), ROW_MS],
    ["ten thousand _", "_".repeat(10_000), ROW_MS],
    ["ten thousand backticks in a line", `a ${"`".repeat(10_000)}`, ROW_MS],
    ["ten thousand ~", "~".repeat(10_000), ROW_MS],
    ["a whole answer of *", "*".repeat(65_536), ROW_MS],
    ["a whole answer of _", "_".repeat(65_536), ROW_MS],
    ["openers never closed", "**a _b ~~c ".repeat(6_000), ROW_MS],
    ["closers with no openers", "a** b_ c~~ ".repeat(6_000), ROW_MS],
    ["words joined by _", "a_".repeat(32_000), ROW_MS],
    ["digits with no dot", `${"1".repeat(65_000)}x`, ROW_MS],
    ["a backtick then marks that pair", `\`${"a**".repeat(21_000)}`, MANY_ELEMENTS_MS],
    ["marks inside marks", "**_~~".repeat(13_000), MANY_ELEMENTS_MS],
    ["code spans", "`a`".repeat(21_000), MANY_ELEMENTS_MS],
    ["list lines", "- a\n".repeat(16_000), MANY_ELEMENTS_MS],
    ["quote lines", "> a\n".repeat(16_000), MANY_ELEMENTS_MS],
    ["fences", "```\n".repeat(16_000), MANY_ELEMENTS_MS],
    ["marks nested in one another, an answer long", MIRRORED, MANY_ELEMENTS_MS],
  ];
  for (const [name, input, limit] of cases) {
    test(`${name} renders in under ${limit} ms`, () => {
      richText(input.slice(0, 200), doc); // warm up
      const started = performance.now();
      richText(input, doc);
      expect(performance.now() - started).toBeLessThan(limit);
    });
  }
});
