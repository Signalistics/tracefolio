// The `artifact` namespace, also served as `self` (runtime/types/artifact.d.ts). The viewer
// shell makes a publish as the viewer (src/ui/bridge.js) and the server decides it; this only refuses
// what the declaration does not grant, before any call, and shapes the answers as the types there say.
import { notGranted } from "../../../src/ui/refusals.js";
import type { Bridge, CallError } from "../bridge";
import { flushStorage } from "../storage";

const notWriter = (): CallError => ({ code: "not_writer", message: "a page cannot be changed by edit(); publish a new version instead" });
const NO_METADATA: FolioArtifactMetadata = { id: "", title: "", type: null };

export function artifact({ call, init }: Bridge): FolioArtifact {
  // The version's declaration grants publish, edit and sync, or none of them, for every viewer.
  const granted = async () => (await init())?.publish === true;

  return {
    publish: async (content: unknown) => {
      if (!(await granted())) throw notGranted();
      await flushStorage(); // before any publish: an html one reloads the view, and the reload reads what the page wrote
      try {
        return (await call("artifact", "publish", [content], { blobs: true })) as FolioPublishResult;
      } catch (err) {
        // Arguments the browser cannot hand to the shell (a function, say) could not be prepared.
        if ((err as CallError).code === "invalid_argument") throw { ...(err as CallError), code: "transform_error" } satisfies CallError;
        throw err;
      }
    },
    edit: async (_ops: unknown[]): Promise<never> => {
      throw (await granted()) ? notWriter() : notGranted();
    },
    // Saves nothing: it runs `fn`, then answers as the declaration grants.
    sync: async (fn: () => unknown): Promise<void> => {
      if (typeof fn === "function") await fn();
      if (!(await granted())) throw notGranted();
    },
    // Never rejects: an answer it could not get is the empty one for every input.
    metadata: async (refs: readonly string[]): Promise<Record<string, FolioArtifactMetadata>> => {
      const inputs = Array.isArray(refs) ? refs.filter((ref): ref is string => typeof ref === "string") : [];
      try {
        return (await call("artifact", "metadata", [inputs])) as Record<string, FolioArtifactMetadata>;
      } catch {
        return Object.fromEntries(inputs.map((ref) => [ref, { ...NO_METADATA }]));
      }
    },
  };
}
