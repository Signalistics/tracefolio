// Docs structured artifact schema and validator.
import { isObject } from "../../values";
import { bad } from "./common";

// ---- docs ----

export type DocsData = { markdown: string };
const MAX_DOCS_CHARS = 2 * 1024 * 1024;

export function parseDocsData(raw: unknown): DocsData {
  if (typeof raw === "string") {
    if (raw.length > MAX_DOCS_CHARS) bad(`document markdown is at most ${MAX_DOCS_CHARS} characters`);
    return { markdown: raw };
  }
  if (!isObject(raw) || typeof raw.markdown !== "string") {
    bad('docs data must be a markdown string or {"markdown": "..."}');
  }
  if (raw.markdown.length > MAX_DOCS_CHARS) bad(`document markdown is at most ${MAX_DOCS_CHARS} characters`);
  return { markdown: raw.markdown };
}

