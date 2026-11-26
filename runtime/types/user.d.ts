// The `user` namespace (runtime/src/caps/user.ts; the facts come from src/domain/people.ts). Served on
// every view, with or without a declaration. Its reads never reject: a call that fails resolves the
// "nothing known" value. What a page learns follows the current version's `user` declaration:
// none gives only the owner and editor facts, `{}` adds an id, and `scopes` adds names
// (`"profile"`) and email addresses (`"email"`).

/** The viewer. Without a `user` declaration: `id` null, `name` "" and the neutral colour. */
interface FolioViewer {
  /** Stable for this person on this artifact, and different on every other artifact. */
  id: string | null;
  /** Their display name with the `profile` scope, else "". */
  name: string;
  /** Always "": Folio keeps no pictures. */
  avatarUrl: string;
  /** A colour picked from the id, so a person keeps theirs. */
  color: string;
  /** With the `email` scope, else null. */
  email: string | null;
  isOwner: boolean;
  /** May publish versions: an Editor or the owner. */
  canEdit: boolean;
}

/** Another person who can open the artifact. An id Folio cannot resolve gets name "", email null. */
interface FolioProfile {
  id: string;
  name: string;
  avatarUrl: string;
  color: string;
  email: string | null;
  isMe: boolean;
  /** Always false. */
  guest: boolean;
  /** Always null. */
  roles: readonly string[] | null;
}

interface FolioUser {
  me(): Promise<FolioViewer>;
  isOwner(): Promise<boolean>;
  canEdit(): Promise<boolean>;
  /**
   * Whether the viewer may do a named action: `"files.write"` (publish), `"assets.write"` (upload or
   * delete any asset), `"people.add"` (change the sharing) or `"data.write"` (the viewer's level lets them
   * write in `db` where only the root rule applies). False for any other name; null when the call fails or
   * `action` is not a string.
   */
  can(action: string): Promise<boolean | null>;
  id(): Promise<string | null>;
  name(): Promise<string>;
  /** Always null. */
  avatarUrl(): Promise<string | null>;
  email(): Promise<string | null>;
  /** One entry per id. Needs the `profile` scope to resolve anyone; `options.roles` changes nothing. */
  profiles(ids: readonly string[] | string, options?: { roles?: boolean }): Promise<Record<string, FolioProfile>>;
  /**
   * Up to 8 people who can open the artifact, whose display name contains `query` (ignoring case),
   * names that start with it first. Empty without the `profile` scope.
   */
  search(query: string): Promise<FolioProfile[]>;
}
