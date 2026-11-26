import { describe, expect, test } from "bun:test";
import { decodeEntities, escapeHtml, pageTitle, wrapPage } from "../src/domain/skeleton.ts";

const HEAD =
  '<!doctype html><html><head><meta charset=utf8><meta name=viewport content="width=device-width,initial-scale=1,viewport-fit=cover"><style>*{box-sizing:border-box}body{margin:0}</style></head><body>';
const TAIL = "</body></html>";

describe("wrapPage", () => {
  test("wraps fragment", () => {
    expect(wrapPage("<p>x</p>")).toBe(`${HEAD}<p>x</p>${TAIL}`);
  });

  test("leaves full document", () => {
    for (const doc of [
      "<!DOCTYPE html><html><body>a</body></html>",
      "<!doctype html><p>b</p>",
      "<!DocType HTML><p>c</p>",
      "  \n<!DOCTYPE html><p>d</p>",
      "﻿<!doctype html><p>e</p>",
    ]) {
      expect(wrapPage(doc)).toBe(doc);
    }
  });

  test("rewrap is stable", () => {
    const once = wrapPage("<h1>Hi</h1><script>1</script>");
    expect(wrapPage(once)).toBe(once);
    const body = once.slice(HEAD.length, once.length - TAIL.length);
    expect(body).toBe("<h1>Hi</h1><script>1</script>");
    expect(wrapPage(body)).toBe(once);
    expect(once.match(/<!doctype/gi)?.length).toBe(1);
  });
});

describe("pageTitle", () => {
  test("title from tag", () => {
    expect(pageTitle("<title>Roster Board</title>", "fb")).toBe("Roster Board");
  });

  test("finds title inside the body and picks the first", () => {
    expect(pageTitle("<body><p>x</p><title>One</title><title>Two</title></body>", "fb")).toBe("One");
  });

  test("trims, collapses whitespace, decodes entities", () => {
    expect(pageTitle("<title>\n  Tom &amp; Jerry\t&lt;3 &gt; &quot;q&quot; it&#39;s &#65;&#x42;  </title>", "fb")).toBe(
      "Tom & Jerry <3 > \"q\" it's AB",
    );
  });

  test("title with attributes and any case", () => {
    expect(pageTitle('<TITLE id="t">Up</TITLE>', "fb")).toBe("Up");
  });

  test("title fallback", () => {
    expect(pageTitle("<p>no title</p>", "fb")).toBe("fb");
    expect(pageTitle("<title>   </title>", "fb")).toBe("fb");
    expect(pageTitle("<title></title>", "fb")).toBe("fb");
  });
});

describe("escapeHtml", () => {
  test("escapes the five characters that matter, ampersand first", () => {
    expect(escapeHtml(`<a href="x" title='y'>&amp;</a>`)).toBe("&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;amp;&lt;/a&gt;");
    expect(decodeEntities(escapeHtml(`a "b" <c> & d`))).toBe(`a "b" <c> & d`);
  });
});
