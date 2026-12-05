// Export: the link a render loads. One home for how it is minted: for a user, for one version, and
// short-lived (a render is capped at 20 s). It is a function so that it is made once the render has
// its place in the queue (a link minted while waiting could expire before its turn).
import type { Database } from "bun:sqlite";
import type { Config } from "../config";
import { accessEpoch } from "../domain/artifacts";
import { INDEX_FILE, PAGE_PREFIX } from "../domain/paths";
import { issueViewToken } from "../domain/viewtoken";

// A link lives for the render, which is minted once it has its place in the queue and is capped at 20 s.
const RENDER_LINK_TTL_SEC = 120;

export function renderLink(db: Database, cfg: Config, artifactId: string, version: number, user: string): () => string {
  return () => {
    const { token } = issueViewToken(cfg, { artifactId, version, user, epoch: accessEpoch(db, artifactId), ttlSec: RENDER_LINK_TTL_SEC });
    return `${cfg.publicContentOrigin}${PAGE_PREFIX}${token}/${INDEX_FILE}`;
  };
}
