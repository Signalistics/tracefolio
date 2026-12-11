// The `permissions` namespace (runtime/src/caps/permissions.ts; the server and viewer shell answer).
// Built in: served on every view and never declared. Capabilities that ask the viewer before running
// (such as `sample`) report "prompt", "granted", or "denied"; other served capabilities report
// "granted"; unserved capabilities report "unavailable".

type FolioPermissionState = "granted" | "prompt" | "denied" | "unavailable";

interface FolioPermissions {
  /** With a name, its state. With none, every served name mapped to its state (a missing name is unavailable). */
  state(): Promise<Record<string, FolioPermissionState>>;
  state(name: string): Promise<FolioPermissionState>;
  /** Requests viewer consent for any named capability currently in "prompt" state, returning the resulting states. */
  request(names?: readonly string[]): Promise<Record<string, FolioPermissionState>>;
  /** Opens the viewer's Permissions dialog for this page; rejects `unavailable` when no viewer dialog exists (e.g. exports). */
  manage(): Promise<void>;
}
