// The Folio HTTP API as seen from a client: one method per route. It knows the wire (paths, headers,
// multipart, the error shape) and nothing about argv, files on disk or printing, so the folio command
// and the importer share it. It never imports the server: the CLI is compiled to a single binary.

// `type` is only accepted when an artifact is created.
export type Details = { title?: string; description?: string; icon?: string; label?: string; type?: string; capabilities?: Record<string, unknown> };
export type FileUpload = { path: string; data: Blob };
export type Created = { id: string; version: number; url: string };
export type Published = { version: number; url: string };
export type ManifestEntry = { sha: string; size: number; type: string };
export type ArtifactSummary = {
  id: string; owner: string; title: string; description: string | null; icon: string | null; type: string | null;
  currentVersion: number; createdAt: string; updatedAt: string; deletedAt: string | null; url: string;
};
export type Grant = { principal: string; level: string };
export type AssetInfo = {
  id: string; url: string; posterUrl: string | null; contentType: string; size: number; filename: string; playable: boolean;
};
export type Shown = {
  artifact: Omit<ArtifactSummary, "url">; versions: { n: number; author: string; label: string | null; createdAt: string }[];
  manifestVersion: number; manifest: Record<string, ManifestEntry>;
  level: string; pinned: boolean; grants?: Grant[];
};
export type Exported = { bytes: Uint8Array; contentType: string; contentDisposition: string | null };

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

  private static multipart(fields: Record<string, string | Blob | undefined>, details: Details, files: FileUpload[]): FormData {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) if (value !== undefined) form.set(name, value);
    for (const key of ["title", "description", "icon", "label", "type"] as const) {
      if (details[key] !== undefined) form.set(key, details[key]);
    }
    if (details.capabilities !== undefined) form.set("capabilities", JSON.stringify(details.capabilities));
    for (const f of files) form.set(`file:${f.path}`, f.data);
    return form;
  }

  create(page: Blob, details: Details, files: FileUpload[]): Promise<Created> {
    return this.json("POST", "/api/artifacts", { body: FolioClient.multipart({ page }, details, files) });
  }

  // `page` is left out to keep the live page; `remove` names files of the live version to drop.
  publish(id: string, baseVersion: number, page: Blob | undefined, details: Details, files: FileUpload[], remove: string[] = []): Promise<Published> {
    const fields = { base_version: String(baseVersion), page, remove: remove.length > 0 ? JSON.stringify(remove) : undefined };
    const body = FolioClient.multipart(fields, details, files);
    return this.json("POST", `/api/artifacts/${id}/versions`, { body });
  }

  // The live version and its files (path -> sha, size, type).
  async liveManifest(id: string): Promise<{ live: number; manifest: Record<string, ManifestEntry> }> {
    const shown = await this.show(id);
    return { live: shown.manifestVersion, manifest: shown.manifest };
  }

  async list(opts: { scope?: string; q?: string; limit?: number; cursor?: string }): Promise<{ items: ArtifactSummary[]; next: string | null }> {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(opts)) if (v !== undefined) params.set(k, String(v));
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

  importZip(zip: Blob): Promise<Created> {
    return this.json("POST", "/api/artifacts/import", { body: zip, headers: { "Content-Type": "application/zip" } });
  }
}
