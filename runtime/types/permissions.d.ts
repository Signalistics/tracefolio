// The `permissions` namespace (runtime/src/caps/permissions.ts; the server answers,
// src/bridge/permissions.ts). Built in: served on every view and never declared. Folio has nothing
// that needs the viewer's consent, so a name this view serves is "granted" and any other is
// "unavailable"; no dialog is ever shown.

type FolioPermissionState = "granted" | "unavailable";

interface FolioPermissions {
  /** With a name, its state. With none, every served name mapped to "granted" (a missing name is unavailable). */
  state(): Promise<Record<string, FolioPermissionState>>;
  state(name: string): Promise<FolioPermissionState>;
  /** The same states as `state`, for the names given, or for every served name. */
  request(names?: readonly string[]): Promise<Record<string, FolioPermissionState>>;
  /** Always rejects `unavailable`: Folio has no permissions panel. */
  manage(): Promise<never>;
}
