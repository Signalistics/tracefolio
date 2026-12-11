// The built-in `permissions` namespace (runtime/types/permissions.d.ts). The server answers
// every verb (src/bridge/permissions.ts); this only names the calls.
import type { Bridge } from "../bridge";

export function permissions({ call }: Bridge): FolioPermissions {
  return {
    // One cast for `state`'s two overloads: the server's answer is the map without a name, the state with one.
    state: ((name?: string) => call("permissions", "state", name === undefined ? [] : [name])) as FolioPermissions["state"],
    request: (names?: readonly string[]) => call("permissions", "request", names === undefined ? [] : [names]) as ReturnType<FolioPermissions["request"]>,
    manage: () => call("permissions", "manage", []).then(() => undefined),
  };
}
