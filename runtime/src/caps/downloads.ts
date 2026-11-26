// The `downloads` namespace (runtime/types/downloads.d.ts). The server checks the name and size and
// the viewer shell asks the viewer (src/ui/bridge.js); this only hands the file over.
import type { Bridge, CallError } from "../bridge";

export function downloads({ call }: Bridge): FolioDownloads {
  return {
    save: async (request: unknown) => {
      try {
        // The data goes as the browser clones it, so a Blob arrives whole.
        return (await call("downloads", "save", [request], { blobs: true })) as { status: "saved" };
      } catch (err) {
        // Arguments the browser cannot hand to the shell are a malformed save.
        if ((err as CallError).code === "invalid_argument") throw { ...(err as CallError), code: "bad_request" } satisfies CallError;
        throw err;
      }
    },
  };
}
