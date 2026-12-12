// Domain: persistent per-(viewer, artifact, capability) consent decisions for capabilities that ask
// the viewer before running (`sample`, `tts`, `dictation`, and device sensors: `camera`, `location`, `screen`, `motion`).
// Owns the `capability_consents` table and the live target summary shown in the consent dialog.
// An absent row means "prompt" (not yet decided); "granted" and "denied" persist until changed.
import type { Database } from "bun:sqlite";
import type { Config } from "../config";
import { emitChange } from "./changes";
import { dictationTargetInfo, type DictationTargetDetail } from "./dictation";
import { filesTargetInfo, type FilesTargetDetail } from "./files";
import type { Viewer } from "./identity";
import { mcpTargetInfo, type McpTargetDetail } from "./mcp-broker";
import { isRemote } from "./models/catalog";
import { ModelError } from "./models/errors";
import { resolve } from "./models/roles";
import { ttsTargetInfo, type TtsTargetDetail } from "./tts";

export const CONSENT_REQUIRED = ["sample", "tts", "dictation", "camera", "location", "screen", "motion", "files", "mcp"] as const;
export type ConsentCapability = (typeof CONSENT_REQUIRED)[number];
export type StoredConsent = "granted" | "denied";
export type ConsentState = StoredConsent | "prompt";
export type PermissionState = ConsentState | "unavailable";

export class ConsentError extends Error {
  constructor(readonly code: "bad_request" | "not_found", message: string) {
    super(message);
    this.name = "ConsentError";
  }
}

export function requiresConsent(cap: string): cap is ConsentCapability {
  return (CONSENT_REQUIRED as readonly string[]).includes(cap);
}

export function getConsent(db: Database, viewerName: string, artifactId: string, cap: ConsentCapability): ConsentState {
  const row = db
    .query("SELECT state FROM capability_consents WHERE viewer = ? AND artifact_id = ? AND capability = ?")
    .get(viewerName, artifactId, cap) as { state: StoredConsent } | null;
  return row === null ? "prompt" : row.state;
}

export function setConsent(
  db: Database,
  viewerName: string,
  artifactId: string,
  cap: string,
  state: unknown,
): { capability: ConsentCapability; state: ConsentState } {
  if (!requiresConsent(cap)) {
    throw new ConsentError("not_found", `${JSON.stringify(cap)} is not a consent-managed capability`);
  }
  if (state !== "granted" && state !== "denied" && state !== "prompt") {
    throw new ConsentError("bad_request", 'state must be "granted", "denied", or "prompt"');
  }
  if (state === "prompt") {
    db.query("DELETE FROM capability_consents WHERE viewer = ? AND artifact_id = ? AND capability = ?")
      .run(viewerName, artifactId, cap);
  } else {
    db.query(
      `INSERT INTO capability_consents (viewer, artifact_id, capability, state, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (viewer, artifact_id, capability) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
    ).run(viewerName, artifactId, cap, state, new Date().toISOString());
  }
  emitChange(artifactId, { type: "consent", viewer: viewerName, capability: cap, state });
  return { capability: cap, state };
}

// Effective permission state for one capability on this view.
export function permissionState(
  db: Database,
  viewer: Viewer,
  artifactId: string,
  serve: readonly string[],
  cap: string,
): PermissionState {
  if (!serve.includes(cap)) return "unavailable";
  if (!requiresConsent(cap)) return "granted";
  if (viewer.kind !== "user") return "unavailable";
  return getConsent(db, viewer.name, artifactId, cap);
}

export type SampleTargetDetail = {
  provider: string | null;
  model: string | null;
  remote: boolean | null;
  anyRemote: boolean;
  configured: boolean;
};

export type PermissionEntry = {
  capability: ConsentCapability;
  state: ConsentState;
  detail?: SampleTargetDetail | TtsTargetDetail | DictationTargetDetail | FilesTargetDetail | McpTargetDetail;
};

const SAMPLE_ROLES = ["default", "smol", "think", "vision"] as const;

// What the viewer's consent/Permissions dialog displays for `sample`: resolved server-side across
// every role `sample` may route to (default, smol, think, vision) so the shell never computes
// provider routing or gives false "local only" reassurance when a non-default tier is remote.
export function sampleTargetInfo(db: Database, person: string): SampleTargetDetail {
  let primary: { provider: string; model: string; remote: boolean } | null = null;
  let anyRemote = false;
  let configured = false;
  for (const role of SAMPLE_ROLES) {
    try {
      const { provider, choice } = resolve(db, person, role);
      const remote = isRemote(provider.baseUrl);
      configured = true;
      if (remote) anyRemote = true;
      if (primary === null) primary = { provider: provider.name, model: choice.model, remote };
    } catch (err) {
      if (!(err instanceof ModelError) || err.code !== "no_model") throw err;
    }
  }
  if (primary === null) {
    return { provider: null, model: null, remote: null, anyRemote: false, configured: false };
  }
  return { provider: primary.provider, model: primary.model, remote: primary.remote, anyRemote, configured };
}

export function listConsentPermissions(
  db: Database,
  viewer: Viewer,
  artifactId: string,
  serve: readonly string[],
  cfg?: Config,
  v?: number,
): PermissionEntry[] {
  if (viewer.kind !== "user") return [];
  const entries: PermissionEntry[] = [];
  for (const cap of CONSENT_REQUIRED) {
    if (!serve.includes(cap)) continue;
    entries.push({
      capability: cap,
      state: getConsent(db, viewer.name, artifactId, cap),
      ...(cap === "sample"
        ? { detail: sampleTargetInfo(db, viewer.name) }
        : cap === "tts"
          ? { detail: ttsTargetInfo(db, viewer.name) }
          : cap === "dictation"
            ? { detail: dictationTargetInfo(db, viewer.name) }
            : cap === "files" && cfg !== undefined
              ? { detail: filesTargetInfo(db, cfg, artifactId, v) }
              : cap === "mcp" && cfg !== undefined
                ? { detail: mcpTargetInfo(db, cfg, artifactId, v) }
                : {}),
    });
  }
  return entries;
}
