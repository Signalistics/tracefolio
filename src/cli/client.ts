// The Folio HTTP API as seen from a client: one method per route. It knows the wire (paths, headers,
// multipart, the error shape) and nothing about argv, files on disk or printing, so the folio command
// and the importer share it. It never imports the server at run time: the CLI is compiled to a single
// binary. The one thing taken from it is a type, erased before the binary is built.
import type { CommentView, ThreadView } from "../domain/comments";

// `type` and `collectionId` are accepted when an artifact is created.
export type Details = {
  title?: string; description?: string; icon?: string; label?: string; type?: string;
  collectionId?: string; capabilities?: Record<string, unknown>;
};
export type FileUpload = { path: string; data: Blob };
export type Created = { id: string; version: number; url: string };
export type Published = { version: number; url: string };
export type ManifestEntry = { sha: string; size: number; type: string };
export type CollectionRef = { id: string; title: string; url?: string };
export type CollectionInfo = {
  id: string; owner: string; title: string; description: string | null;
  createdAt: string; updatedAt: string; url: string; level: string;
  canManage: boolean; canAdd: boolean; artifactCount: number; shared: boolean;
  thumbnails: string[];
};
export type ShownCollection = {
  collection: CollectionInfo;
  grants?: Grant[];
  grantLevels?: string[];
};
export type ArtifactSummary = {
  id: string; owner: string; title: string; description: string | null; icon: string | null; type: string | null;
  collectionId?: string | null; collection?: CollectionRef | null;
  currentVersion: number; createdAt: string; updatedAt: string; deletedAt: string | null; url: string;
};
export type Grant = { principal: string; level: string };
export type AssetInfo = {
  id: string; url: string; posterUrl: string | null; originalUrl?: string | null;
  contentType: string; size: number; filename: string; playable: boolean | null;
  fps?: number | null; transcodeStatus?: string | null; transcodeError?: string | null;
};
export type UploadSessionInfo = {
  id: string; artifactId: string; filename: string; contentType: string;
  size: number; offset: number; chunkBytes: number; autoVideoPage: boolean;
  createdAt: string; updatedAt: string; expiresAt: string;
};
export type ChunkUploadResult =
  | { done: false; upload: UploadSessionInfo }
  | { done: true; asset: AssetInfo; version?: number };
export type Shown = {
  artifact: Omit<ArtifactSummary, "url">; versions: { n: number; author: string; label: string | null; createdAt: string }[];
  manifestVersion: number; manifest: Record<string, ManifestEntry>;
  level: string; pinned: boolean; grants?: Grant[];
};
export type Exported = { bytes: Uint8Array; contentType: string; contentDisposition: string | null };
// What an agent may send with a comment: `then` is only "agent" (the model is for a person's own view).
export type NewThread = { text: string; version: number; anchor?: { quote: { exact: string } }; then?: "agent" };
export type WaitingItem = { artifact: { id: string; title: string; url: string }; thread: ThreadView };
export type { CommentView, ThreadView };

// An answer other than success, in the server's one error shape. `body` is the whole `error` object,
// so a conflict still carries `live` and `manifest`.
export class FolioApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly body: Record<string, unknown> = {}) {
    super(message);
    this.name = "FolioApiError";
  }
}

export class FolioClient {
  private readonly server: string;
  private readonly token: string;

  constructor(opts: { server: string; token: string }) {
    this.server = opts.server.replace(/\/+$/, "");
    this.token = opts.token;
  }

  private async request(method: string, path: string, init: { body?: BodyInit; headers?: Record<string, string> } = {}): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(this.server + path, { method, body: init.body, headers: { Authorization: `Bearer ${this.token}`, ...init.headers } });
    } catch {
      // The cause is not repeated: it may quote the request, and the token is in the request.
      throw new FolioApiError(0, "unreachable", `cannot reach ${this.server}`);
    }
    if (res.ok) return res;
    let error: Record<string, unknown> = {};
    try {
      const parsed = (await res.json()) as { error?: Record<string, unknown> };
      if (typeof parsed.error === "object" && parsed.error !== null) error = parsed.error;
    } catch {
      // Not the Folio error shape (a gateway page, say); the status stands in.
    }
    throw new FolioApiError(
      res.status,
      typeof error.code === "string" ? error.code : `http_${res.status}`,
      typeof error.message === "string" ? error.message : res.statusText || `HTTP ${res.status}`,
      error,
    );
  }

  private async json<T>(method: string, path: string, init?: { body?: BodyInit; headers?: Record<string, string> }): Promise<T> {
    return (await (await this.request(method, path, init)).json()) as T;
  }

  private static multipart(fields: Record<string, string | Blob | undefined>, details: Details, files: FileUpload[], includeCreateOnly: boolean): FormData {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) if (value !== undefined) form.set(name, value);
    for (const key of ["title", "description", "icon", "label"] as const) {
      if (details[key] !== undefined) form.set(key, details[key]);
    }
    if (includeCreateOnly) {
      if (details.type !== undefined) form.set("type", details.type);
      if (details.collectionId !== undefined) form.set("collection_id", details.collectionId);
    }
    if (details.capabilities !== undefined) form.set("capabilities", JSON.stringify(details.capabilities));
    for (const f of files) form.set(`file:${f.path}`, f.data);
    return form;
  }

  create(page: Blob, details: Details, files: FileUpload[]): Promise<Created> {
    return this.json("POST", "/api/artifacts", { body: FolioClient.multipart({ page }, details, files, true) });
  }

  // `page` is left out to keep the live page; `remove` names files of the live version to drop.
  publish(id: string, baseVersion: number, page: Blob | undefined, details: Details, files: FileUpload[], remove: string[] = []): Promise<Published> {
    const fields = { base_version: String(baseVersion), page, remove: remove.length > 0 ? JSON.stringify(remove) : undefined };
    const body = FolioClient.multipart(fields, details, files, false);
    return this.json("POST", `/api/artifacts/${id}/versions`, { body });
  }

  // The live version and its files (path -> sha, size, type).
  async liveManifest(id: string): Promise<{ live: number; manifest: Record<string, ManifestEntry> }> {
    const shown = await this.show(id);
    return { live: shown.manifestVersion, manifest: shown.manifest };
  }

  async list(opts: { scope?: string; q?: string; limit?: number; cursor?: string; collection?: string; unfiled?: boolean }): Promise<{ items: ArtifactSummary[]; next: string | null }> {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(opts)) {
      if (v === undefined) continue;
      if (k === "unfiled") {
        if (v) params.set("unfiled", "1");
      } else {
        params.set(k, String(v));
      }
    }
    const query = params.size > 0 ? `?${params}` : "";
    return this.json("GET", `/api/artifacts${query}`);
  }

  show(id: string): Promise<Shown> {
    return this.json("GET", `/api/artifacts/${id}`);
  }

  // One file of a version (the current one unless `version` is given), as bytes.
  async file(id: string, path: string, version?: number): Promise<Uint8Array> {
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    const query = version === undefined ? "" : `?v=${version}`;
    return (await this.request("GET", `/api/artifacts/${id}/files/${encoded}${query}`)).bytes();
  }

  async trash(id: string): Promise<void> {
    await this.request("DELETE", `/api/artifacts/${id}`);
  }

  async restore(id: string): Promise<void> {
    await this.request("POST", `/api/artifacts/${id}/restore`);
  }

  async pin(id: string): Promise<void> {
    await this.request("POST", `/api/artifacts/${id}/pin`);
  }

  async unpin(id: string): Promise<void> {
    await this.request("DELETE", `/api/artifacts/${id}/pin`);
  }

  async setGrants(id: string, grants: Grant[]): Promise<Grant[]> {
    const body = JSON.stringify({ grants });
    return (await this.json<{ grants: Grant[] }>("PUT", `/api/artifacts/${id}/grants`, { body, headers: { "Content-Type": "application/json" } })).grants;
  }

  // The file goes to the server as the raw request body, so a large video is never held in memory here.
  uploadAsset(id: string, file: { data: Blob; filename: string; contentType: string }): Promise<AssetInfo> {
    return this.json("POST", `/api/artifacts/${id}/assets`, {
      body: file.data,
      headers: { "Content-Type": file.contentType, "X-Filename": encodeURIComponent(file.filename) },
    });
  }

  createVideoArtifact(opts: {
    filename: string; contentType: string; size: number; title?: string; description?: string; collectionId?: string;
  }): Promise<{ artifact: Created; upload: UploadSessionInfo }> {
    return this.json("POST", "/api/artifacts/video", {
      body: JSON.stringify(opts),
      headers: { "Content-Type": "application/json" },
    });
  }

  createTyped(opts: {
    type: "docs" | "slides" | "spreadsheet" | "dashboard" | "design" | "design-system";
    title: string;
    description?: string;
    data?: unknown;
    collectionId?: string;
  }): Promise<Created & { type: string }> {
    return this.json("POST", "/api/artifacts/typed", {
      body: JSON.stringify(opts),
      headers: { "Content-Type": "application/json" },
    });
  }

  async startUpload(id: string, opts: { filename: string; contentType: string; size: number }): Promise<UploadSessionInfo> {
    const res = await this.json<{ upload: UploadSessionInfo }>("POST", `/api/artifacts/${id}/uploads`, {
      body: JSON.stringify(opts),
      headers: { "Content-Type": "application/json" },
    });
    return res.upload;
  }

  async uploadStatus(id: string, uploadId: string): Promise<{ offset: number; size: number }> {
    const res = await this.request("HEAD", `/api/artifacts/${id}/uploads/${uploadId}`);
    const offset = Number(res.headers.get("upload-offset") ?? "0");
    const size = Number(res.headers.get("upload-length") ?? "0");
    return { offset, size };
  }

  uploadChunk(id: string, uploadId: string, offset: number, chunk: Blob): Promise<ChunkUploadResult> {
    return this.json("PUT", `/api/artifacts/${id}/uploads/${uploadId}?offset=${offset}`, {
      body: chunk,
      headers: { "Content-Type": "application/octet-stream" },
    });
  }

  async cancelUpload(id: string, uploadId: string): Promise<void> {
    await this.request("DELETE", `/api/artifacts/${id}/uploads/${uploadId}`);
  }

  // Uploads a Blob/BunFile in resumable chunks, querying HEAD offset on transient network/5xx errors.
  async uploadFileResumable(
    id: string,
    file: { data: Blob; filename: string; contentType: string; size: number },
    existing?: UploadSessionInfo,
  ): Promise<{ asset: AssetInfo; version?: number }> {
    const session = existing ?? await this.startUpload(id, {
      filename: file.filename, contentType: file.contentType, size: file.size,
    });
    const chunkBytes = session.chunkBytes > 0 ? session.chunkBytes : 8 * 1024 * 1024;
    let offset = session.offset;
    let retries = 0;

    while (offset < file.size) {
      const end = Math.min(offset + chunkBytes, file.size);
      const chunk = file.data.slice(offset, end);
      try {
        const res = await this.uploadChunk(id, session.id, offset, chunk);
        retries = 0;
        if (res.done) return { asset: res.asset, version: res.version };
        offset = res.upload.offset;
      } catch (err) {
        const retryable = err instanceof FolioApiError
          ? err.status === 0 || err.status >= 500 || err.code === "offset_mismatch" || err.code === "busy"
          : true;
        if (!retryable || retries >= 5) throw err;
        retries++;
        await new Promise((r) => setTimeout(r, Math.min(500 * retries, 3000)));
        try {
          const status = await this.uploadStatus(id, session.id);
          offset = status.offset;
        } catch {
          // Network may still be recovering; let the loop retry up to the cap.
        }
      }
    }
    throw new FolioApiError(0, "upload_incomplete", "upload ended before the server finalized the asset");
  }

  async exportArtifact(id: string, format: string, opts: { paper?: string; version?: number } = {}): Promise<Exported> {
    const params = new URLSearchParams({ format });
    if (opts.paper !== undefined) params.set("paper", opts.paper);
    if (opts.version !== undefined) params.set("v", String(opts.version));
    const res = await this.request("GET", `/api/artifacts/${id}/export?${params}`);
    return {
      bytes: await res.bytes(),
      contentType: res.headers.get("content-type") ?? "application/octet-stream",
      contentDisposition: res.headers.get("content-disposition"),
    };
  }

  // A capability call on version `v`, through the route the viewer shell relays a page's calls to.
  async runtime(id: string, v: number, cap: string, method: string, args: unknown[]): Promise<unknown> {
    const body = JSON.stringify({ v, cap, method, args });
    return (await this.json<{ value: unknown }>("POST", `/api/artifacts/${id}/runtime`, { body, headers: { "Content-Type": "application/json" } })).value;
  }

  // ---- comments ----

  // `show` is open, resolved, all or waiting; the server judges it. Threads carry their first comment only.
  async threads(id: string, show?: string): Promise<ThreadView[]> {
    const query = show === undefined ? "" : `?show=${encodeURIComponent(show)}`;
    return (await this.json<{ threads: ThreadView[] }>("GET", `/api/artifacts/${id}/comments${query}`)).threads;
  }

  // One thread with every comment, by its number.
  async thread(id: string, n: number): Promise<ThreadView> {
    return (await this.json<{ thread: ThreadView }>("GET", `/api/artifacts/${id}/comments/${n}`)).thread;
  }

  private async sendThread(method: string, path: string, body: Record<string, unknown>): Promise<ThreadView> {
    const sent = { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } };
    return (await this.json<{ thread: ThreadView }>(method, path, sent)).thread;
  }

  startThread(id: string, thread: NewThread): Promise<ThreadView> {
    return this.sendThread("POST", `/api/artifacts/${id}/comments`, thread);
  }

  replyToThread(id: string, n: number, reply: { text: string }): Promise<ThreadView> {
    return this.sendThread("POST", `/api/artifacts/${id}/comments/${n}/replies`, reply);
  }

  changeThread(id: string, n: number, change: { resolved?: boolean; waiting?: boolean }): Promise<ThreadView> {
    return this.sendThread("PATCH", `/api/artifacts/${id}/comments/${n}`, change);
  }

  // Every thread waiting for an agent, on every artifact the token may comment on.
  async waiting(): Promise<WaitingItem[]> {
    return (await this.json<{ items: WaitingItem[] }>("GET", "/api/comments/waiting")).items;
  }

  // ---- collections ----

  async listCollections(opts: { scope?: string; q?: string; addable?: boolean } = {}): Promise<CollectionInfo[]> {
    const params = new URLSearchParams();
    if (opts.scope !== undefined) params.set("scope", opts.scope);
    if (opts.q !== undefined) params.set("q", opts.q);
    if (opts.addable === true) params.set("addable", "1");
    const query = params.size > 0 ? `?${params}` : "";
    return (await this.json<{ collections: CollectionInfo[] }>("GET", `/api/collections${query}`)).collections;
  }

  showCollection(id: string): Promise<ShownCollection> {
    return this.json("GET", `/api/collections/${id}`);
  }

  async createCollection(opts: { title: string; description?: string }): Promise<CollectionInfo> {
    const body = JSON.stringify({ title: opts.title, ...(opts.description !== undefined ? { description: opts.description } : {}) });
    return (await this.json<{ collection: CollectionInfo }>("POST", "/api/collections", { body, headers: { "Content-Type": "application/json" } })).collection;
  }

  async updateCollection(id: string, patch: { title?: string; description?: string | null }): Promise<CollectionInfo> {
    const body = JSON.stringify(patch);
    return (await this.json<{ collection: CollectionInfo }>("PATCH", `/api/collections/${id}`, { body, headers: { "Content-Type": "application/json" } })).collection;
  }

  deleteCollection(id: string): Promise<{ deleted: true; unfiled: number }> {
    return this.json("DELETE", `/api/collections/${id}`);
  }

  async setCollectionGrants(id: string, grants: Grant[]): Promise<Grant[]> {
    const body = JSON.stringify({ grants });
    return (await this.json<{ grants: Grant[] }>("PUT", `/api/collections/${id}/grants`, { body, headers: { "Content-Type": "application/json" } })).grants;
  }

  moveArtifact(id: string, collectionId: string | null): Promise<{ artifactId: string; collection: { id: string; title: string } | null }> {
    const body = JSON.stringify({ collectionId });
    return this.json("PUT", `/api/artifacts/${id}/collection`, { body, headers: { "Content-Type": "application/json" } });
  }

  importZip(zip: Blob): Promise<Created> {
    return this.json("POST", "/api/artifacts/import", { body: zip, headers: { "Content-Type": "application/zip" } });
  }
}
