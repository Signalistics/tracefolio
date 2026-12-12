// The `files` capability (runtime/types/files.d.ts): read-only access to an admin-allowlisted
// directory on the server, gated by per-artifact viewer consent.
import type { Bridge } from "../bridge";

export function files(bridge: Bridge): FolioFiles {
  return {
    info: () => bridge.call("files", "info", []) as Promise<FolioFilesInfo>,
    list: (path?: string) => bridge.call("files", "list", path === undefined ? [] : [path]) as Promise<FolioFileList>,
    stat: (path?: string) => bridge.call("files", "stat", path === undefined ? [] : [path]) as Promise<FolioFileStat>,
    read: (path: string) => bridge.call("files", "read", [path]) as Promise<FolioFileRead>,
    search: (query: string, opts?: FolioFileSearchOptions) =>
      bridge.call("files", "search", opts === undefined ? [query] : [query, opts]) as Promise<FolioFileSearchResult>,
  };
}
