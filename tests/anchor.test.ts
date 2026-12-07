// The page runtime's anchors (runtime/src/anchor.ts), in real jsdom documents: describing a clicked
// element or a selection, and finding the spot again in the same or a changed document.
import { describe as group, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { ANCHOR_LIMITS, checkedAnchor, labelFor, type Anchor } from "../src/domain/comments/anchor";
import { describe, fileOf, finder, locate } from "../runtime/src/anchor";

const page = (body: string): Document => new JSDOM(`<!DOCTYPE html><html><head><title>t</title></head><body>${body}</body></html>`).window.document;
const one = (doc: Document, selector: string): Element => {
  const el = doc.querySelector(selector);
  if (el === null) throw new Error(`no ${selector} in the test page`);
  return el;
};
const anchorOf = (described: Omit<Anchor, "file">): Anchor => ({ file: "index.html", ...described });
// A range over `exact` inside the first text node under `selector` that holds it.
function selectText(doc: Document, selector: string, exact: string): Range {
  const walker = doc.createTreeWalker(one(doc, selector), 4 /* NodeFilter.SHOW_TEXT */);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const at = node.nodeValue!.indexOf(exact);
    if (at < 0) continue;
    const range = doc.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + exact.length);
    return range;
  }
  throw new Error(`no text ${exact} under ${selector}`);
}
// A box for an element, which jsdom does not lay out.
function placeBox(el: Element, box: { left: number; top: number; width: number; height: number }): void {
  el.getBoundingClientRect = () => ({ ...box, x: box.left, y: box.top, right: box.left + box.width, bottom: box.top + box.height, toJSON: () => box });
}

group("describe(element)", () => {
  test("the path climbs from body by tag:nth-of-type(k) and names the element", () => {
    const doc = page(`<main><p>one</p><div>x</div><p>two <b>bold</b></p></main>`);
    const b = one(doc, "b");
    const anchor = describe(b);
    expect(anchor.path).toBe("body > main:nth-of-type(1) > p:nth-of-type(2) > b:nth-of-type(1)");
    expect(doc.querySelector(anchor.path!)).toBe(b);
    expect(describe(doc.body).path).toBe("body");
  });

  test("a unique id that needs no escaping is a step and the path stops climbing there", () => {
    const doc = page(`<section id="intro"><div><span>hi</span></div></section><p id="twice">a</p><p id="twice">b</p><p id="a b">c</p><p id="1x">d</p>`);
    const span = one(doc, "span");
    expect(describe(span).path).toBe("#intro > div:nth-of-type(1) > span:nth-of-type(1)");
    expect(doc.querySelector(describe(span).path!)).toBe(span);
    // an id used twice, or one a selector cannot hold as written, is not a step
    const ps = doc.querySelectorAll("p");
    expect(describe(ps[1]!).path).toBe("body > p:nth-of-type(2)");
    expect(describe(ps[2]!).path).toBe("body > p:nth-of-type(3)");
    expect(describe(ps[3]!).path).toBe("body > p:nth-of-type(4)");
    for (const p of ps) expect(doc.querySelector(describe(p).path!)).toBe(p);
    // an id longer than a whole path is not a step either
    const longId = page(`<div id="${"i".repeat(1100)}"><img></div>`);
    expect(describe(one(longId, "img")).path).toBe("body > div:nth-of-type(1) > img:nth-of-type(1)");
  });

  test("a tag name a selector cannot hold as written is counted among all its siblings", () => {
    const doc = page(`<foo.bar>x</foo.bar><foo class="bar">y</foo><p>first</p><p><span>s</span><o:p>inside <i>deep</i><img></o:p></p>`);
    const [fooBar, foo, , p2] = [...doc.body.children] as Element[];
    expect(describe(fooBar!).path).toBe("body > *:nth-child(1)");
    expect(doc.querySelector(describe(fooBar!).path!)).toBe(fooBar!);
    expect(doc.querySelector(describe(foo!).path!)).toBe(foo!);
    const op = p2!.children[1]!;
    expect(op.localName).toBe("o:p");
    expect(describe(op).path).toBe("body > p:nth-of-type(2) > *:nth-child(2)");
    for (const el of [op, one(doc, "i"), one(doc, "img")]) expect(doc.querySelector(describe(el).path!)).toBe(el);
    // an anchor with no quote under such an element is found by its path
    expect(locate(anchorOf(describe(one(doc, "img"))), doc)?.element).toBe(one(doc, "img"));
  });

  test("an SVG element keeps its name as the document has it, so the path still finds it", () => {
    const doc = page(`<svg><foreignObject><p>inside</p></foreignObject></svg>`);
    const p = one(doc, "p");
    expect(doc.querySelector(describe(p).path!)).toBe(p);
  });

  test("the quote is the start of the element's text, white space made one space, at most 256 characters", () => {
    const doc = page(`<p>\n   Hello\n\t  <em>big</em>   world  \n</p><div>${"word ".repeat(100)}</div><h2>😀${"😀".repeat(300)}</h2>`);
    const p = describe(one(doc, "p"));
    expect(p.quote?.exact).toBe("Hello big world");
    expect(p.label).toBe("Hello big world");
    const long = describe(one(doc, "div")).quote!;
    expect(Array.from(long.exact).length).toBeLessThanOrEqual(ANCHOR_LIMITS.exactChars);
    expect(long.exact).toBe(("word ".repeat(100)).slice(0, 256).trimEnd());
    const emoji = describe(one(doc, "h2"));
    expect(emoji.quote!.exact).toBe("😀".repeat(256)); // counted by code points, none split
    expect(emoji.label).toBe(labelFor(emoji.quote!.exact));
  });

  test("text inside script, style, noscript and template is not part of the quote", () => {
    const doc = page(`<div>shown<script>var hidden = 1;</script><style>p{}</style><noscript>no</noscript><template>tpl</template> too</div>`);
    expect(describe(one(doc, "div")).quote?.exact).toBe("shown too");
  });

  test("the edges of block elements read as white space, with or without white space in the markup", () => {
    for (const html of [`<ul><li>Apple</li><li>Pear</li></ul>`, `<ul>\n  <li>Apple</li>\n  <li>Pear</li>\n</ul>`]) {
      expect(describe(one(page(html), "ul")).label).toBe("Apple Pear");
    }
    expect(describe(one(page(`<p>one<br>two</p>`), "p")).quote?.exact).toBe("one two");
    expect(describe(one(page(`<table><tr><td>a</td><td>b</td></tr><tr><td>c</td></tr></table>`), "table")).quote?.exact).toBe("a b c");
    // inline elements are no edge
    expect(describe(one(page(`<p>bo<b>ld</b>er</p>`), "p")).quote?.exact).toBe("bolder");
  });

  test("the label is the quote's first 60 characters", () => {
    const doc = page(`<p>${"abcdefghij".repeat(10)}</p>`);
    const anchor = describe(one(doc, "p"));
    expect(anchor.label).toBe("abcdefghij".repeat(6));
    expect(anchor.label).toBe(labelFor(anchor.quote!.exact));
  });

  test("an element with no text has no quote, and its tag name is its label", () => {
    const doc = page(`<p>before</p><IMG src="x.png"><div>   </div>`);
    const img = describe(one(doc, "img"));
    expect(img.quote).toBeUndefined();
    expect(img.label).toBe("img");
    expect(describe(one(doc, "div")).quote).toBeUndefined();
    expect(describe(one(doc, "div")).label).toBe("div");
  });

  test("with a point, x and y are its place in the element's box, held to 0..1; without one, 0.5", () => {
    const doc = page(`<div>box</div>`);
    const div = one(doc, "div");
    placeBox(div, { left: 100, top: 50, width: 200, height: 100 });
    expect(describe(div, { clientX: 150, clientY: 125 })).toMatchObject({ x: 0.25, y: 0.75 });
    expect(describe(div, { clientX: 10, clientY: 900 })).toMatchObject({ x: 0, y: 1 });
    expect(describe(div)).toMatchObject({ x: 0.5, y: 0.5 });
  });

  test("a path past its byte limit is left out when there is a quote", () => {
    const doc = page(`${"<div>".repeat(60)}<span>deep words</span>${"</div>".repeat(60)}`);
    const anchor = describe(one(doc, "span"));
    expect(anchor.path).toBeUndefined();
    expect(anchor.quote?.exact).toBe("deep words");
  });

  test("with no quote, a path past its limit describes the nearest ancestor whose path fits", () => {
    const doc = page(`${"<div>".repeat(200)}<img>${"</div>".repeat(200)}`);
    const img = one(doc, "img");
    const anchor = describe(img, { clientX: 30, clientY: 40 });
    expect(anchor.quote).toBeUndefined();
    expect(new TextEncoder().encode(anchor.path!).length).toBeLessThanOrEqual(ANCHOR_LIMITS.pathBytes);
    const ancestor = doc.querySelector(anchor.path!)!;
    expect(ancestor.contains(img)).toBe(true);
    // the child of that ancestor on the way to the image would not fit
    const next = [...ancestor.children].find((c) => c.contains(img))!;
    expect(new TextEncoder().encode(`${anchor.path} > ${next.localName}:nth-of-type(1)`).length).toBeGreaterThan(ANCHOR_LIMITS.pathBytes);
    // x and y are the point's place in the ancestor's box
    placeBox(ancestor, { left: 0, top: 0, width: 60, height: 80 });
    expect(describe(img, { clientX: 30, clientY: 20 })).toMatchObject({ path: anchor.path, x: 0.5, y: 0.25 });
  });

  test("very deep markup is described within the path limit and found again", () => {
    const depth = 5000;
    const doc = page(`${"<div>".repeat(depth)}<img><span>bottom</span>${"</div>".repeat(depth)}`);
    const img = describe(one(doc, "img"));
    expect(new TextEncoder().encode(img.path!).length).toBeLessThanOrEqual(ANCHOR_LIMITS.pathBytes);
    expect(locate(anchorOf(describe(one(doc, "span"))), doc)?.element).toBe(one(doc, "span"));
  });
});

group("describe(range)", () => {
  test("the quote is the selected text, with up to 64 characters before and after it", () => {
    const before = "x".repeat(80);
    const doc = page(`<p>${before} the quick brown fox jumps over the lazy dog ${"y".repeat(80)}</p>`);
    const anchor = describe(selectText(doc, "p", "brown fox"));
    expect(anchor.quote).toEqual({ exact: "brown fox", prefix: `${"x".repeat(53)} the quick `, suffix: ` jumps over the lazy dog ${"y".repeat(39)}` });
    expect(Array.from(anchor.quote!.prefix)).toHaveLength(64);
    expect(Array.from(anchor.quote!.suffix)).toHaveLength(64);
    expect(anchor.path).toBe("body > p:nth-of-type(1)");
    expect(anchor.label).toBe("brown fox");
  });

  test("a selection across elements is quoted as read, and its path is the common ancestor", () => {
    const doc = page(`<article><p>first <b>bold</b> line</p>\n  <p>second   line</p></article>`);
    const range = doc.createRange();
    range.setStart(one(doc, "b").firstChild!, 2);
    range.setEnd(one(doc, "p:nth-of-type(2)").firstChild!, 6);
    const anchor = describe(range);
    expect(anchor.quote).toEqual({ exact: "ld line second", prefix: "first bo", suffix: " line" });
    expect(anchor.path).toBe("body > article:nth-of-type(1)");
    expect(checkedAnchor(anchorOf(anchor))).toEqual(anchorOf(anchor)); // the server takes it as it is, label and all
  });

  test("a long selection is cut at 256 characters", () => {
    const doc = page(`<p>${"z".repeat(300)} tail</p>`);
    const range = doc.createRange();
    range.selectNodeContents(one(doc, "p"));
    const quote = describe(range).quote!;
    expect(quote.exact).toBe("z".repeat(256));
    expect(quote.suffix).toBe(`${"z".repeat(44)} tail`);
  });

  test("an emoji at the edge of the context is never split", () => {
    const doc = page(`<p>${"😀".repeat(70)}mid${"😀".repeat(70)}</p>`);
    const quote = describe(selectText(doc, "p", "mid")).quote!;
    expect(quote.prefix).toBe("😀".repeat(64));
    expect(quote.suffix).toBe("😀".repeat(64));
  });
});

group("locate", () => {
  test("on the same document it gives the same element, and the quote's text as its range", () => {
    const doc = page(`<p>one</p><p>two words here</p>`);
    const p = one(doc, "p:nth-of-type(2)");
    const found = locate(anchorOf(describe(p)), doc);
    expect(found?.element).toBe(p);
    expect(found?.range?.toString()).toBe("two words here");
  });

  test("a selection is found again with its range", () => {
    const doc = page(`<p>alpha <i>beta</i> gamma</p>`);
    const found = locate(anchorOf(describe(selectText(doc, "p", "alpha"))), doc);
    expect(found?.element).toBe(one(doc, "p"));
    expect(found?.range?.toString()).toBe("alpha");
  });

  test("after a paragraph is inserted above it, the quote still finds it", () => {
    const html = `<p>first</p><p>the spot</p>`;
    const anchor = anchorOf(describe(one(page(html), "p:nth-of-type(2)")));
    const changed = page(`<p>new</p>${html}`);
    const found = locate(anchor, changed);
    expect(found?.element).toBe(one(changed, "p:nth-of-type(3)"));
    expect(found?.range?.toString()).toBe("the spot");
  });

  test("reflowed markup still matches", () => {
    const anchor = anchorOf(describe(one(page(`<p>a long   sentence\n here</p>`), "p")));
    const changed = page(`<div>\n  <p>\n    a long sentence here\n  </p>\n</div>`);
    expect(locate(anchor, changed)?.element).toBe(one(changed, "p"));
  });

  test("a quote across paragraphs matches the same page with its markup spaced or minified", () => {
    const spaced = `<main>\n  <p>end of one</p>\n  <p>start of two</p>\n</main>`;
    const minified = `<main><p>end of one</p><p>start of two</p></main>`;
    for (const [from, to] of [[spaced, minified], [minified, spaced]] as const) {
      const doc = page(from);
      const range = doc.createRange();
      range.setStart(one(doc, "p").firstChild!, 7);
      range.setEnd(one(doc, "p:nth-of-type(2)").firstChild!, 5);
      const anchor = anchorOf(describe(range));
      expect(anchor.quote).toEqual({ exact: "one start", prefix: "end of ", suffix: " of two" });
      const other = page(to);
      const found = locate(anchor, other);
      expect(found?.element).toBe(one(other, "main"));
      // the range starts and ends in the paragraphs' own text
      expect(found?.range?.startContainer).toBe(one(other, "p").firstChild!);
      expect(found?.range?.startOffset).toBe(7);
      expect(found?.range?.endContainer).toBe(one(other, "p:nth-of-type(2)").firstChild!);
      expect(found?.range?.endOffset).toBe(5);
    }
  });

  test("with the element's words changed and the quote nowhere, null", () => {
    const anchor = anchorOf(describe(one(page(`<p>old words</p>`), "p")));
    const changed = page(`<p>new words</p>`);
    expect(changed.querySelector(anchor.path!)).not.toBeNull();
    expect(locate(anchor, changed)).toBeNull();
  });

  test("on the version it was made on, the path alone finds a spot whose words the page changed; on another, null", () => {
    const anchor = anchorOf(describe(one(page(`<p>Seen 0 times</p><p id="b">other</p>`), "p")));
    const changed = page(`<p>Seen 3 times</p><p id="b">other</p>`);
    expect(locate(anchor, changed, { made: true })).toEqual({ element: one(changed, "p"), range: null });
    expect(locate(anchor, changed, { made: false })).toBeNull();
    expect(locate(anchor, changed)).toBeNull();
    // the quote, when it is there, still decides, made or not
    const moved = page(`<p>new first</p><p>Seen 0 times</p>`);
    expect(locate(anchor, moved, { made: true })?.element).toBe(one(moved, "p:nth-of-type(2)"));
    // a path that names nothing finds nothing either way
    expect(locate(anchor, page(`<div>Seen 3 times</div>`), { made: true })).toBeNull();
    // a quote only of white space falls back to the path the same way
    const blank = { file: "index.html", path: "body > p:nth-of-type(1)", quote: { exact: "  ", prefix: "", suffix: "" }, label: "" };
    expect(locate(blank, changed, { made: true })?.element).toBe(one(changed, "p"));
    expect(locate(blank, changed)).toBeNull();
  });

  test("with the same words twice, the prefix and suffix choose the one described", () => {
    const doc = page(`<p>cats say: hello there, friend</p><p>dogs say: hello there, pal</p>`);
    const { path: _path, ...described } = describe(selectText(doc, "p:nth-of-type(2)", "hello there"));
    const found = locate(anchorOf(described), doc);
    expect(found?.element).toBe(one(doc, "p:nth-of-type(2)"));
    // a stale path that names nothing falls back to the search, which still chooses by context
    expect(locate(anchorOf({ ...described, path: "body > p:nth-of-type(9)" }), doc)?.element).toBe(one(doc, "p:nth-of-type(2)"));
    // a path naming an element that still holds the quote wins over a better context elsewhere
    const p1 = one(doc, "p:nth-of-type(1)");
    expect(locate(anchorOf({ ...described, path: "body > p:nth-of-type(1)" }), doc)?.element).toBe(p1);
    expect(locate(anchorOf({ ...described, path: "body > p:nth-of-type(1)" }), doc)?.range?.startContainer.parentNode).toBe(p1);
    // with no context to tell them apart, the first in document order
    const bare = locate({ file: "index.html", quote: { exact: "hello there", prefix: "", suffix: "" } }, doc);
    expect(bare?.element).toBe(one(doc, "p:nth-of-type(1)"));
  });

  test("a one-character quote is chosen among several by its prefix and suffix", () => {
    const doc = page(`<span>1:</span><b>x</b> <span>2:</span><b>x</b> <span>3:</span><b>x</b>`);
    const found = locate(checkedAnchor({ quote: { exact: "x", prefix: "2:", suffix: " 3:" } }), doc);
    expect(found?.element).toBe(one(doc, "b:nth-of-type(2)"));
    expect(found?.range?.toString()).toBe("x");
  });

  test("a quote alone (an agent's) finds the text and gives a range", () => {
    const doc = page(`<div><p>Intro</p><p>The <b>pricing</b> table is wrong</p></div>`);
    const found = locate(checkedAnchor({ quote: { exact: "pricing table" } }), doc);
    expect(found?.element).toBe(one(doc, "div > p:nth-of-type(2)"));
    expect(found?.range?.toString()).toBe("pricing table");
    // its white space is read as the page's is
    expect(locate(checkedAnchor({ quote: { exact: "The\n  pricing" } }), doc)?.range?.toString()).toBe("The pricing");
    expect(locate(checkedAnchor({ quote: { exact: "not on the page" } }), doc)).toBeNull();
  });

  test("a quote spanning two elements is found, and its element is the smallest holding all of it", () => {
    const doc = page(`<section><p>end of one</p> <p>start of two</p></section>`);
    const found = locate(checkedAnchor({ quote: { exact: "one start" } }), doc);
    expect(found?.element).toBe(one(doc, "section"));
    expect(found?.range?.toString()).toBe("one start");
  });

  test("an anchor with no quote is found by its path alone", () => {
    const doc = page(`<p>a</p><img><img>`);
    const img = one(doc, "img:nth-of-type(2)");
    const found = locate(anchorOf(describe(img)), doc);
    expect(found?.element).toBe(img);
    expect(found?.range).toBeNull();
    expect(locate(checkedAnchor({ path: "body > video:nth-of-type(1)" }), doc)).toBeNull();
    expect(locate(checkedAnchor({ path: "not a [selector" }), doc)).toBeNull();
  });
});

group("finder", () => {
  test("one finder reads the document's text once for all the anchors it is given, and finds each as locate does", () => {
    const doc = page(`<p id="a">first spot</p><p>second spot</p><img>`);
    const anchors = [
      anchorOf(describe(one(doc, "#a"))), anchorOf(describe(selectText(doc, "p:nth-of-type(2)", "second"))),
      anchorOf(describe(one(doc, "img"))), checkedAnchor({ quote: { exact: "not here" } }),
    ];
    const expected = anchors.map((a) => locate(a, doc));
    // The document's text is read from its body, so each reading asks for the body once.
    let readings = 0;
    const body = doc.body;
    Object.defineProperty(doc, "body", { get: () => (readings++, body) });
    const find = finder(doc);
    expect(readings).toBe(0); // nothing read until an anchor with a quote asks
    const found = anchors.map((a) => find(a));
    expect(readings).toBe(1);
    expect(found.map((f) => f?.element ?? null)).toEqual(expected.map((f) => f?.element ?? null));
    expect(found.map((f) => f?.range?.toString() ?? null)).toEqual(expected.map((f) => f?.range?.toString() ?? null));
    expect(found.map((f) => f?.element.localName ?? null)).toEqual(["p", "p", "img", null]);
  });
});

test("every anchor describe returns passes checkedAnchor once file is set", () => {
  const doc = page(`<main id="m"><p>  Some <em>text</em> here  </p><img>${"<div>".repeat(200)}<span>deep</span><b></b>${"</div>".repeat(200)}<h1>${"é".repeat(400)}</h1></main>`);
  const anchors = [
    ...[...doc.querySelectorAll("*")].map((el) => describe(el, { clientX: 3, clientY: 4 })),
    describe(selectText(doc, "p", "Some")),
    describe(selectText(doc, "h1", "é".repeat(300))),
  ];
  for (const anchor of anchors) expect(checkedAnchor(anchorOf(anchor))).toEqual(anchorOf(anchor));
});

test("fileOf names the artifact file a page address is", () => {
  expect(fileOf("/v/tok.sig/index.html")).toBe("index.html");
  expect(fileOf("/v/tok.sig/")).toBe("index.html");
  expect(fileOf("/v/tok.sig")).toBe("index.html");
  expect(fileOf("/v/tok.sig/docs/a%20b.html")).toBe("docs/a b.html");
  expect(fileOf("/v/tok.sig/%E0%A4%A")).toBe("index.html"); // cannot be served: never where comments run
  expect(fileOf("/elsewhere/page.html")).toBe("index.html");
});
