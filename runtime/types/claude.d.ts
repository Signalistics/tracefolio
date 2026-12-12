// Folio's page API: what `window.claude.use(name)` hands a page. Written from Folio's own runtime
// (runtime/src) and server (src/bridge/dispatch.ts); docs/page-api.md describes the same in prose.
// The files in this folder are global declarations: a page project can add the folder to its
// tsconfig `include` to type its calls.

/** What a refused call rejects with: a plain object, never an Error. Some codes carry more fields. */
interface FolioCallError {
  code: string;
  message: string;
  [field: string]: unknown;
}

/** The namespaces Folio can serve, by the name a page passes to `use()`. `self` is an older name for `artifact`. */
interface FolioCapabilities {
  artifact: FolioArtifact;
  self: FolioArtifact;
  assets: FolioAssets;
  camera: FolioCamera;
  db: FolioDb;
  dictation: FolioDictation;
  downloads: FolioDownloads;
  files: FolioFiles;
  location: FolioLocation;
  mcp: FolioMcp;
  motion: FolioMotion;
  room: FolioRoom;
  sample: FolioSample;
  screen: FolioScreen;
  tts: FolioTts;
  user: FolioUser;
  permissions: FolioPermissions;
}

/**
 * Names Folio does not serve: `use()` resolves null for each. All but `desktop` may still be declared
 * (the declaration is stored with the version); declaring `desktop` refuses the publish.
 */
type FolioUnservedCapability = "comments" | "desktop";

interface FolioClaude {
  /**
   * The namespace when this view serves it, else null. Null also when the page is not in Folio's viewer
   * (opened on its own) or the viewer has not answered within 10 seconds. Asking twice for a served
   * name gives the same frozen object.
   */
  use<N extends keyof FolioCapabilities>(name: N): Promise<FolioCapabilities[N] | null>;
  use(name: FolioUnservedCapability): Promise<null>;
  use(name: string): Promise<object | null>;
}

interface Window {
  claude: FolioClaude;
}
