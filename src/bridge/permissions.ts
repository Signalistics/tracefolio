// Bridge: the built-in `permissions` capability (runtime/types/permissions.d.ts). Nothing served
// needs the viewer's consent, so every served capability is "granted" and every other name, declared
// or not, is "unavailable".
import { CallError, invalidArgument } from "./errors";

function stateOf(serve: readonly string[], name: string): FolioPermissionState {
  return serve.includes(name) ? "granted" : "unavailable";
}

// The no-argument map: available capabilities only, so an absent key reads as "unavailable".
function allStates(serve: readonly string[]): Record<string, FolioPermissionState> {
  return Object.fromEntries(serve.map((name) => [name, "granted" as const]));
}

export function permissionsCall(method: string, args: unknown[], serve: readonly string[]): unknown {
  switch (method) {
    case "state": {
      if (args.length === 0) return allStates(serve);
      const [name] = args;
      if (args.length > 1 || typeof name !== "string") throw invalidArgument("state takes one capability name, or none");
      return stateOf(serve, name);
    }
    case "request": {
      // Nothing is askable, so a request reads the same states without a dialog.
      if (args.length === 0) return allStates(serve);
      const [names] = args;
      if (args.length > 1 || !Array.isArray(names) || !names.every((n) => typeof n === "string")) {
        throw invalidArgument("request takes an array of capability names, or nothing");
      }
      return Object.fromEntries(names.map((name: string) => [name, stateOf(serve, name)]));
    }
    case "manage":
      if (args.length > 0) throw invalidArgument("manage takes no arguments");
      throw new CallError("unavailable", "this viewer has no Permissions panel");
    default:
      throw invalidArgument(`permissions has no method ${JSON.stringify(method)}`);
  }
}
