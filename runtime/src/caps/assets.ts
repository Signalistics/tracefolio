// The `assets` namespace (runtime/types/assets.d.ts). The viewer shell uploads the Blob as the
// viewer (src/ui/bridge.js) and the server decides every call (src/domain/assets.ts); this only hands
// them over, and says what a call the browser could not send is.
import type { Bridge, CallError } from "../bridge";

export function assets({ call }: Bridge): FolioAssets {
  return {
    upload: async (blob: Blob, options?: { type?: string }) => {
      try {
        return (await call("assets", "upload", [blob, options], { blobs: true })) as FolioUploadedAsset;
      } catch (err) {
        // Arguments the browser cannot hand to the shell (a function, say) are a malformed call.
        if ((err as CallError).code === "invalid_argument") throw { ...(err as CallError), code: "invalid_request" } satisfies CallError;
        throw err;
      }
    },
    list: () => call("assets", "list", []) as ReturnType<FolioAssets["list"]>,
    delete: (ref: string) => call("assets", "delete", [ref]) as ReturnType<FolioAssets["delete"]>,
  };
}
