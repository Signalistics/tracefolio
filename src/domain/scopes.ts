// Domain rule: the library scopes, i.e. which artifacts a viewer's list shows.
//   mine = owned by the viewer, shared = visible but owned by someone else,
//   pinned = visible and pinned by the viewer, all = everything visible.
import type { Database } from "bun:sqlite";
import { actingUser, ownedCollectionIds, ownedIds, visibleCollectionIds, visibleIds } from "./access";
import type { Viewer } from "./identity";
import { pinnedIds } from "./pins";

export const SCOPES = ["mine", "shared", "all", "pinned"] as const;
export type Scope = (typeof SCOPES)[number];

// The tab a library opens on: the viewer's own work, unless they have none and others have shared
// something with them.
export function defaultScope(db: Database, viewer: Viewer): Scope {
  if (ownedIds(db, viewer).length > 0 || ownedCollectionIds(db, viewer).length > 0) return "mine";
  if (idsInScope(db, viewer, "shared").length > 0) return "shared";
  const ownedCols = new Set(ownedCollectionIds(db, viewer));
  const hasSharedCol = visibleCollectionIds(db, viewer).some((id) => !ownedCols.has(id));
  return hasSharedCol ? "shared" : "mine";
}

export function idsInScope(db: Database, viewer: Viewer, scope: Scope): string[] {
  if (scope === "mine") return ownedIds(db, viewer);
  const visible = visibleIds(db, viewer);
  if (scope === "all") return visible;
  if (scope === "shared") {
    const owned = new Set(ownedIds(db, viewer));
    return visible.filter((id) => !owned.has(id));
  }
  const pinned = new Set(pinnedIds(db, actingUser(viewer)));
  return visible.filter((id) => pinned.has(id));
}
