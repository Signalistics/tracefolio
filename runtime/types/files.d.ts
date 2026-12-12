// The `files` capability: read-only access to an admin-configured directory alias (`FOLIO_FILES_ROOTS`),
// gated by explicit per-artifact viewer consent. Paths are always relative to the declared root/subpath.

interface FolioFilesInfo {
  root: string;
  path: string;
  readOnly: true;
}

interface FolioFileEntry {
  name: string;
  path: string;
  kind: "file" | "dir";
  size: number;
  modifiedAt: string;
}

interface FolioFileList {
  path: string;
  entries: FolioFileEntry[];
  truncated: boolean;
}

interface FolioFileStat {
  path: string;
  kind: "file" | "dir";
  size: number;
  modifiedAt: string;
}

interface FolioFileRead {
  path: string;
  text: string;
  size: number;
  modifiedAt: string;
}

interface FolioFileSearchOptions {
  path?: string;
  maxResults?: number;
  caseSensitive?: boolean;
}

interface FolioFileSearchMatch {
  path: string;
  line: number;
  column: number;
  preview: string;
}

interface FolioFileSearchResult {
  matches: FolioFileSearchMatch[];
  truncated: boolean;
  filesSearched: number;
}

interface FolioFiles {
  /** Metadata about the declared read-only root alias (never reveals host filesystem paths). */
  info(): Promise<FolioFilesInfo>;
  /** Lists entries in the declared root or a relative subdirectory (up to 200 entries). */
  list(path?: string): Promise<FolioFileList>;
  /** Returns kind, size, and modified timestamp for a relative path. */
  stat(path?: string): Promise<FolioFileStat>;
  /** Reads a UTF-8 text file up to 1 MiB. Rejects binary files and sensitive filenames. */
  read(path: string): Promise<FolioFileRead>;
  /** Searches UTF-8 text files under the declared root (or a relative subpath). */
  search(query: string, opts?: FolioFileSearchOptions): Promise<FolioFileSearchResult>;
}
