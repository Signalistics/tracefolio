// Domain rule: the viewer as the db access rules see them (an id for `{self}` subtrees and a db
// level), and which of a set of document paths they may read. The SSE route and the db capability
// both ask here, so the two never disagree about what a viewer may read.
import type { Config } from "../../config";
import type { Level } from "../access";
import type { Viewer } from "../identity";
import { viewerIdOf } from "../people";
import { access, dbLevel, type DbLevel, type Rule } from "./rules";

export type DbSubject = { viewerId: string; level: DbLevel };

// `level` is the viewer's Folio level on the artifact, which the caller has already established.
export function dbSubject(cfg: Pick<Config, "idSecret">, artifactId: string, viewer: Viewer, level: Level): DbSubject {
  return { viewerId: viewerIdOf(cfg, artifactId, viewer), level: dbLevel(level) };
}

// May the viewer read the document or collection at `path`?
export function canRead(rules: Rule[], subject: DbSubject, path: string): boolean {
  return access(rules, path, subject.viewerId, subject.level).read;
}

// Each path is judged on its own: under a `read: "self"` prefix a viewer may read their own
// documents though not the collection that holds them.
export function readablePaths(rules: Rule[], subject: DbSubject, paths: string[]): string[] {
  return paths.filter((path) => canRead(rules, subject, path));
}
