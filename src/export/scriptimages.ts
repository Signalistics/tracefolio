// Export: images a page's scripts name at run time, for the single HTML file. The file has no server
// behind it, so the version's image files travel in a table, and a small resolver placed before the
// page's scripts answers image addresses from it. Images only: fetch and workers are not emulated.
import type { VersionRecord } from "../domain/artifacts";

const WORDS = /[\p{L}\p{N}_-]+/gu;

// The image files a script could name, judged from the page's code. A name built at run time still
// has to spell its folder (`img/`, with the slash: a bare "img" is usually the tag) or its extension;
// a wrong guess only costs size. A file the markup already carries is added only for its folder or
// name, not for a common extension.
export function imagesScriptsCouldName(
  manifest: VersionRecord["manifest"], code: string, inMarkup: (path: string) => boolean,
): string[] {
  const words = new Set(code.match(WORDS) ?? []);
  const named = (s: string) => {
    const parts = s.match(WORDS) ?? [];
    return parts.length > 0 && parts.every((w) => words.has(w));
  };
  const folders = new Map<string, boolean>();
  const folderNamed = (folder: string) => {
    if (!folders.has(folder)) folders.set(folder, code.includes(`${folder}/`));
    return folders.get(folder)!;
  };
  return Object.keys(manifest).filter((path) => {
    if (!manifest[path]!.type.startsWith("image/")) return false;
    const segments = path.split("/");
    const name = segments.at(-1)!;
    const dot = name.lastIndexOf(".");
    if (segments.length > 1 && folderNamed(segments[0]!)) return true;
    if (named(dot > 0 ? name.slice(0, dot) : name)) return true;
    return dot > 0 && !inMarkup(path) && words.has(name.slice(dot + 1));
  });
}

// Runs in the exported page, before its scripts. Addresses are rewritten before the browser sees them
// (property, setAttribute, markup), so a table image never starts a failing load and never fires the
// page's onerror. The observer catches what arrives any other way, such as a cloned template.
function installImageResolver(entries: [string, string][]): void {
  const files = new Map(entries);
  const lookup = (value: string): string | null => {
    if (/^\s*(?:data|blob):/i.test(value)) return null;
    try {
      const url = new URL(value, document.baseURI);
      if (url.protocol !== location.protocol || url.host !== location.host) return null;
      const folder = location.pathname.slice(0, location.pathname.lastIndexOf("/") + 1);
      if (!url.pathname.startsWith(folder)) return null;
      return files.get(decodeURIComponent(url.pathname.slice(folder.length))) ?? null;
    } catch {
      return null;
    }
  };
  const one = (value: string) => lookup(value) ?? value;
  const many = (value: string) => {
    let changed = false;
    const out = value.split(/,\s+/).map((candidate) => {
      const trimmed = candidate.trim();
      const space = trimmed.search(/\s/);
      const found = lookup(space < 0 ? trimmed : trimmed.slice(0, space));
      if (found === null) return candidate;
      changed = true;
      return found + (space < 0 ? "" : trimmed.slice(space));
    });
    return changed ? out.join(", ") : value;
  };
  const mapperFor = (tag: string, attribute: string): ((value: string) => string) | null => {
    const picture = tag === "img" || tag === "source";
    if (attribute === "src") return picture ? one : null;
    if (attribute === "srcset") return picture ? many : null;
    if (attribute === "poster") return tag === "video" ? one : null;
    if (attribute === "href" || attribute === "xlink:href") return tag === "image" ? one : null;
    return null;
  };
  const fixed = (el: Element, name: unknown, value: unknown) => {
    const mapper = typeof name === "string" ? mapperFor(el.localName, name.toLowerCase()) : null;
    return mapper ? mapper(String(value)) : value;
  };

  const TAG = /<(img|source|video|image)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
  const ATTRIBUTE = /([^\s=/>"']+)(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  const RAW_TEXT = /^(?:script|style|textarea|title|xmp|iframe|noembed|noframes|plaintext)$/;
  const rewrite = (target: Node, markup: unknown) => {
    if (typeof markup !== "string" || RAW_TEXT.test((target as Element).localName ?? "")) return markup;
    return markup.replace(TAG, (_whole, tag: string, body: string) => `<${tag}${body.replace(
      ATTRIBUTE,
      (attribute: string, name: string, equals: string, double?: string, single?: string, bare?: string) => {
        const value = double ?? single ?? bare ?? "";
        const out = mapperFor(tag.toLowerCase(), name.toLowerCase())?.(value) ?? value;
        return out === value ? attribute : `${name}${equals}"${out.replace(/"/g, "&quot;")}"`;
      },
    )}>`);
  };

  const wrapSetter = (proto: object, property: string, wrap: (self: Element, value: unknown) => unknown) => {
    const native = Object.getOwnPropertyDescriptor(proto, property);
    if (!native?.set) return;
    const set = native.set;
    Object.defineProperty(proto, property, { ...native, set(this: Element, value: unknown) { set.call(this, wrap(this, value)); } });
  };
  for (const [proto, properties] of [
    [HTMLImageElement.prototype, ["src", "srcset"]],
    [HTMLSourceElement.prototype, ["src", "srcset"]],
    [HTMLVideoElement.prototype, ["poster"]],
  ] as [object, string[]][]) {
    for (const property of properties) wrapSetter(proto, property, (self, value) => fixed(self, property, value));
  }
  wrapSetter(Element.prototype, "innerHTML", rewrite);
  wrapSetter(ShadowRoot.prototype, "innerHTML", rewrite);
  wrapSetter(Element.prototype, "outerHTML", rewrite);

  const { setAttribute, setAttributeNS, insertAdjacentHTML } = Element.prototype;
  // Called with too few arguments, each still throws as the browser's own does.
  Element.prototype.setAttribute = function (this: Element, ...args: [string, string]) {
    if (args.length >= 2) args[1] = fixed(this, args[0], args[1]) as string;
    setAttribute.apply(this, args);
  };
  Element.prototype.setAttributeNS = function (this: Element, ...args: [string | null, string, string]) {
    if (args.length >= 3) args[2] = fixed(this, args[1], args[2]) as string;
    setAttributeNS.apply(this, args);
  };
  Element.prototype.insertAdjacentHTML = function (this: Element, ...args: [InsertPosition, string]) {
    if (args.length >= 2) args[1] = rewrite(this, args[1]) as string;
    insertAdjacentHTML.apply(this, args);
  };

  const ATTRIBUTES = ["src", "srcset", "poster", "href", "xlink:href"];
  const sweep = (el: Element) => {
    for (const name of ATTRIBUTES) {
      const value = el.getAttribute(name);
      const out = value === null ? null : mapperFor(el.localName, name)?.(value);
      if (out && out !== value) setAttribute.call(el, name, out);
    }
  };
  new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "attributes") sweep(record.target as Element);
      for (const node of Array.from(record.addedNodes)) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        sweep(node as Element);
        (node as Element).querySelectorAll("img,source,video,image").forEach(sweep);
      }
    }
  }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ATTRIBUTES });
}

// The script's code. `<` is escaped in the table, so no file name can end the script element.
export function imageResolverCode(entries: [string, string][]): string {
  const table = JSON.stringify(entries).replace(/</g, "\\u003c");
  return `(${installImageResolver.toString()})(${table});`;
}
