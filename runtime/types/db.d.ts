// The `db` namespace (runtime/src/caps/db.ts; the server side is src/bridge/dispatch.ts and
// src/domain/db/). Served when the version shown declares `db`; the access rules always come from the
// current version, and every call is refused `unavailable` when it declares no `db`. JSON documents at
// slash paths: a document path has an even number of segments, a collection path an odd number. A
// builder given a path that breaks the grammar throws a TypeError at once; everything else is decided
// by the server, and a refusal rejects with a FolioCallError (`invalid_argument`, `quota_exceeded`,
// `unavailable`, `revoked`, or `not_granted` for a write from an exported copy). A page's database
// holds at most 25,000 documents.

type FolioDocumentData = Record<string, unknown>;

/** Folio keeps no local copy, so both are always false. */
interface FolioSnapshotMetadata {
  fromCache: boolean;
  hasPendingWrites: boolean;
}

/** Frozen, data included. A document the viewer may not read looks the same as one that does not exist. */
interface FolioDocumentSnapshot {
  id: string;
  exists: boolean;
  data(): FolioDocumentData | undefined;
  metadata: FolioSnapshotMetadata;
}

/** Indexes are positions in the previous and the new list; -1 where the document is absent. */
interface FolioDocumentChange {
  type: "added" | "modified" | "removed";
  doc: FolioDocumentSnapshot;
  oldIndex: number;
  newIndex: number;
}

interface FolioQuerySnapshot {
  docs: FolioDocumentSnapshot[];
  size: number;
  empty: boolean;
  /** Against the last delivery; on the first, every document is `added`. */
  docChanges(): FolioDocumentChange[];
  metadata: FolioSnapshotMetadata;
}

type FolioUnsubscribe = () => void;

/**
 * Hears the one error that ends a listener: `invalid_argument`, `resource_exhausted` (more than 64 live
 * listeners in one view), `revoked`, `quota_exceeded` or `not_granted`. Other failures are retried
 * quietly, from 1 s up to 30 s apart. With no callback the error is reported as an uncaught error is.
 */
type FolioErrorCallback = (error: FolioCallError) => void;

/** Holding a document for a while: one holder at a time, until its lease runs out. */
interface FolioAcquireOptions {
  /** Any non-empty string of at most 200 bytes that names the claimant. */
  holder: string;
  /** Lease length in ms: 30000 when left out or 0, else kept between 1000 and 600000. */
  ttlMs?: number;
  /** Merged into the document when the lease is taken. A document that does not exist is created. */
  data?: FolioDocumentData;
}

/** Taken (or renewed by the same holder): `acquired`, `version`, `expiresAt`, `holder`. Held by someone else: `acquired: false` and `expiresAt`. */
interface FolioAcquireResult {
  acquired: boolean;
  version?: number;
  expiresAt?: string;
  holder?: string;
}

type FolioQueryOperator = "==" | "!=" | "<" | "<=" | ">" | ">=" | "in" | "not-in" | "array-contains";

/** Filters and ordering act on top-level fields; a document without the field matches no filter. */
interface FolioQuery {
  /** Up to 10 filters; `in` and `not-in` take an array of at most 30 values. `value` may not be undefined. */
  where(field: string, op: FolioQueryOperator, value: unknown): FolioQuery;
  /** One per query. Without it, results come in document id order. Documents missing the field come last. */
  orderBy(field: string, direction?: "asc" | "desc"): FolioQuery;
  /** 1 to 1000. */
  limit(n: number): FolioQuery;
  get(): Promise<FolioQuerySnapshot>;
  /** Calls `next` with the first result and again each time the result changes. */
  onSnapshot(next: (snapshot: FolioQuerySnapshot) => void, error?: FolioErrorCallback): FolioUnsubscribe;
}

interface FolioDocumentRef {
  /** The last segment of the path. */
  id: string;
  path: string;
  get(): Promise<FolioDocumentSnapshot>;
  /** Replaces the whole document, creating it if needed. At most 256 KiB of JSON, nested at most 32 deep. */
  set(data: FolioDocumentData): Promise<void>;
  /** Merges into an existing document: objects key by key, anything else (arrays too) replaced. */
  update(data: FolioDocumentData): Promise<void>;
  /** Documents below this path stay. */
  delete(): Promise<void>;
  acquire(options: FolioAcquireOptions): Promise<FolioAcquireResult>;
  /** Calls `next` with the first read and again each time the document changes. */
  onSnapshot(next: (snapshot: FolioDocumentSnapshot) => void, error?: FolioErrorCallback): FolioUnsubscribe;
  collection(path: string): FolioCollectionRef;
}

interface FolioCollectionRef extends FolioQuery {
  path: string;
  /** With no id, a new random 20-character one. */
  doc(id?: string): FolioDocumentRef;
  /** `set` on a new document with a random id. */
  add(data: FolioDocumentData): Promise<FolioDocumentRef>;
}

interface FolioDb {
  doc(path: string): FolioDocumentRef;
  collection(path: string): FolioCollectionRef;
}
