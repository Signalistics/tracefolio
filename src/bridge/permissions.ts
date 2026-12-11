// Bridge: the built-in `permissions` capability (runtime/types/permissions.d.ts).
// Delegates consent lookup to src/domain/permissions.ts: capabilities that require viewer consent
// (such as `sample`) return "prompt", "granted", or "denied"; other served capabilities are
// "granted"; unserved capabilities are "unavailable". In a live viewer shell, `request()` and
// `manage()` are intercepted by src/ui/bridge.js to show the consent or Permissions dialog; direct
// dispatch (and read-only exports) stays side-effect-free.
import type { Database } from "bun:sqlite";
import type { Viewer } from "../domain/identity";
import { permissionState } from "../domain/permissions";
import { CallError, invalidArgument } from "./errors";

function allStates(db: Database, viewer: Viewer, artifactId: string, serve: readonly string[]): Record<string, FolioPermissionState> {
  return Object.fromEntries(serve.map((name) => [name, permissionState(db, viewer, artifactId, serve, name)]));
}

export function permissionsCall(
  db: Database,
  viewer: Viewer,
  artifactId: string,
  method: string,
  args: unknown[],
  serve: readonly string[],
): unknown {
  switch (method) {
    case "state": {
      if (args.length === 0) return allStates(db, viewer, artifactId, serve);
      const [name] = args;
      if (args.length > 1 || typeof name !== "string") throw invalidArgument("state takes one capability name, or none");
      return permissionState(db, viewer, artifactId, serve, name);
    }
    case "request": {
      if (args.length === 0) return allStates(db, viewer, artifactId, serve);
      const [names] = args;
      if (args.length > 1 || !Array.isArray(names) || !names.every((n) => typeof n === "string")) {
        throw invalidArgument("request takes an array of capability names, or nothing");
      }
      return Object.fromEntries(names.map((name: string) => [name, permissionState(db, viewer, artifactId, serve, name)]));
    }
    case "manage":
      if (args.length > 0) throw invalidArgument("manage takes no arguments");
      throw new CallError("unavailable", "this viewer has no Permissions panel");
    default:
      throw invalidArgument(`permissions has no method ${JSON.stringify(method)}`);
  }
}
