// The `user` namespace (runtime/types/user.d.ts). The server decides every fact
// (src/domain/people.ts); this only shapes them as the types there say: reads never reject, so a failed
// call gives the "not available" value, and each one-field read is a projection of `me()`.
import { NEUTRAL_COLOR } from "../../../src/domain/colors";
import type { Bridge } from "../bridge";

// A call that failed has no answer to take the neutral colour from, so it comes from its one home.
const NO_VIEWER: FolioViewer = { id: null, name: "", avatarUrl: "", color: NEUTRAL_COLOR, email: null, isOwner: false, canEdit: false };

export function user({ call }: Bridge): FolioUser {
  const read = async <T>(method: string, args: unknown[], fallback: T): Promise<T> => {
    try {
      return (await call("user", method, args)) as T;
    } catch {
      return fallback;
    }
  };
  const me = () => read<FolioViewer>("me", [], { ...NO_VIEWER });

  return {
    isOwner: async () => (await me()).isOwner,
    canEdit: async () => (await me()).canEdit,
    can: (capability: string) => (typeof capability === "string" ? read<boolean | null>("can", [capability], null) : Promise.resolve(null)),
    me,
    id: async () => (await me()).id,
    name: async () => (await me()).name,
    avatarUrl: async (): Promise<string | null> => null, // Folio keeps no profile pictures
    email: async () => (await me()).email,
    profiles: async (ids: readonly string[] | string, _options?: { roles?: boolean }): Promise<Record<string, FolioProfile>> => {
      // Roles are never answered here, so the option changes nothing.
      const wanted = [...new Set((typeof ids === "string" ? [ids] : Array.isArray(ids) ? ids : []).filter((id) => typeof id === "string"))];
      const unresolved = Object.fromEntries(
        wanted.map((id) => [id, { id, name: "", avatarUrl: "", color: NEUTRAL_COLOR, email: null, isMe: false, guest: false, roles: null } as FolioProfile]),
      );
      return read<Record<string, FolioProfile>>("profiles", [wanted], unresolved);
    },
    search: (query: string) => (typeof query === "string" ? read<FolioProfile[]>("search", [query], []) : Promise.resolve([])),
  };
}
