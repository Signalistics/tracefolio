// The `db` namespace (runtime/types/db.d.ts). The server applies the access rules and runs
// every verb (src/domain/db/index.ts, through src/bridge/dispatch.ts). This builds refs, checks their
// paths with the server's own grammar (src/domain/db/paths.ts, bundled here: one grammar, two
// callers), mints ids with the server's own rule (src/domain/ids.ts, bundled the same way), shapes
// answers into frozen snapshots, and keeps listeners fresh: each re-reads when the shell pushes a
// `db` event naming its document, or a document in its collection (the shell has already narrowed
// those events to the paths this viewer may read), and all of them on a `resync` (the shell's stream
// reopened after a gap).
import { pathProblem, type PathKind } from "../../../src/domain/db/paths";
import { randomBase62 } from "../../../src/domain/ids";
import type { Bridge, CallError } from "../bridge";

type DocAnswer = { id: string; exists: boolean; data?: FolioDocumentData };
type RowAnswer = { id: string; data: FolioDocumentData };
type Filter = [field: string, op: string, value: unknown];
// A query as its builders have shaped it; `problem` is a mistake the server will be told of at call time.
type Spec = { where: Filter[]; orderBy?: [field: string, dir: string]; limit?: number; problem?: string };

const MAX_SUBSCRIPTIONS = 64; // per view
const ID_LENGTH = 20; // a document id add() and doc() mint
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;
// Every answer comes from the store itself: Folio keeps no copy and applies no write before it lands.
const METADATA: FolioSnapshotMetadata = Object.freeze({ fromCache: false, hasPendingWrites: false });
// Codes that end a listener. Any other (`unavailable`, or a code this runtime does not know) is a
// passing condition, retried in silence.
const TERMINAL: ReadonlySet<string> = new Set([
  "invalid_argument", "resource_exhausted", "revoked", "quota_exceeded",
  "not_granted", "capability_disabled", "capability_removed", "transform_error",
]);

function checked(path: unknown, kind: PathKind): string {
  const problem = pathProblem(path, kind);
  if (problem !== null) throw new TypeError(problem);
  return path as string;
}

// A segment a builder joins onto a path; anything but a string (an un-awaited id, say) is refused here.
function segment(value: unknown, what: string): string {
  if (typeof value !== "string") throw new TypeError(`${what} must be a string, not ${typeof value}`);
  return value;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

function docSnapshot(id: string, data: FolioDocumentData | undefined): FolioDocumentSnapshot {
  const body = data === undefined ? undefined : deepFreeze(data);
  return Object.freeze({ id, exists: body !== undefined, data: () => body, metadata: METADATA });
}

function querySnapshot(docs: FolioDocumentSnapshot[], changes: FolioDocumentChange[]): FolioQuerySnapshot {
  const frozenDocs = Object.freeze(docs) as FolioDocumentSnapshot[];
  const frozenChanges = Object.freeze(changes) as FolioDocumentChange[];
  return Object.freeze({ docs: frozenDocs, size: docs.length, empty: docs.length === 0, docChanges: () => frozenChanges, metadata: METADATA });
}

const change = (type: FolioDocumentChange["type"], doc: FolioDocumentSnapshot, oldIndex: number, newIndex: number): FolioDocumentChange =>
  Object.freeze({ type, doc, oldIndex, newIndex });

// The transitions from one delivered list to the next: removals in the old order, then additions and
// modifications in the new. Indexes are positions in each list. A document whose snapshot object did
// not change did not change.
function changesBetween(before: FolioDocumentSnapshot[], after: FolioDocumentSnapshot[]): FolioDocumentChange[] {
  const oldIndex = new Map(before.map((d, i) => [d.id, i]));
  const newIds = new Set(after.map((d) => d.id));
  const out: FolioDocumentChange[] = [];
  before.forEach((d, i) => {
    if (!newIds.has(d.id)) out.push(change("removed", d, i, -1));
  });
  after.forEach((d, i) => {
    const was = oldIndex.get(d.id);
    if (was === undefined) out.push(change("added", d, -1, i));
    else if (before[was] !== d) out.push(change("modified", d, was, i));
  });
  return out;
}

const parentOf = (path: string): string => path.slice(0, path.lastIndexOf("/"));

export function db({ call, onPush, onRevoked }: Bridge): FolioDb {
  type Listener = { matches: (changed: string) => boolean; refresh: () => void };
  const live = new Set<Listener>();

  onPush("db", (data) => {
    const paths = (data as { paths?: unknown } | null)?.paths;
    if (!Array.isArray(paths)) return;
    for (const listener of [...live]) {
      if (paths.some((p) => typeof p === "string" && listener.matches(p))) listener.refresh();
    }
  });
  // The shell's stream reopened after a gap, so any change may have been missed: every listener re-reads,
  // and one whose answer did not change delivers nothing.
  onPush("resync", () => {
    for (const listener of [...live]) listener.refresh();
  });

  const readDoc = (path: string) => call("db", "get", [{ path }]) as Promise<DocAnswer>;
  const readQuery = async (path: string, spec: Spec): Promise<RowAnswer[]> => {
    if (spec.problem !== undefined) throw { code: "invalid_argument", message: spec.problem } satisfies CallError;
    return call("db", "query", [{ path, where: spec.where, orderBy: spec.orderBy, limit: spec.limit }]) as Promise<RowAnswer[]>;
  };

  // One live listener: a first read, then a re-read for each push that `matches`, one read at a time
  // (a push during a read asks for one more afterwards). It ends on unsubscribe, or with the one
  // terminal error its `onError` hears (a page that passed none has it reported instead).
  function subscribe<T>(read: () => Promise<T>, deliver: (answer: T) => void, matches: Listener["matches"], onError: FolioErrorCallback | undefined): FolioUnsubscribe {
    const fail = (e: CallError) => {
      try {
        if (typeof onError === "function") onError(e);
        else reportError(e);
      } catch (err) {
        reportError(err);
      }
    };
    if (live.size >= MAX_SUBSCRIPTIONS) {
      let cancelled = false; // after unsubscribe returns, nothing fires
      queueMicrotask(() => {
        if (!cancelled) fail({ code: "resource_exhausted", message: `a view may hold at most ${MAX_SUBSCRIPTIONS} live subscriptions` });
      });
      return () => {
        cancelled = true;
      };
    }
    let dead = false;
    let reading = false;
    let again = false;
    let retryMs = RETRY_MIN_MS;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const end = () => {
      if (dead) return;
      dead = true;
      live.delete(listener);
      stopHearingRevoke();
      clearTimeout(retryTimer);
    };
    const terminate = (e: CallError) => {
      if (dead) return;
      end();
      fail(e);
    };
    const refresh = () => {
      if (dead) return;
      if (reading) {
        again = true;
        return;
      }
      reading = true;
      clearTimeout(retryTimer);
      read().then((answer) => {
        if (dead) return;
        retryMs = RETRY_MIN_MS;
        deliver(answer);
      }, (e: CallError) => {
        if (dead) return;
        if (typeof e?.code === "string" && TERMINAL.has(e.code)) {
          terminate(e);
          return;
        }
        retryTimer = setTimeout(refresh, retryMs);
        retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
      }).finally(() => {
        reading = false;
        if (again && !dead) {
          again = false;
          refresh();
        }
      });
    };
    const listener: Listener = { matches, refresh };
    live.add(listener);
    const stopHearingRevoke = onRevoked(terminate);
    refresh();
    return end;
  }

  // The page's callback runs in its own frame of trouble: a throw is reported, the listener lives on.
  const tell = <S>(next: (snap: S) => void, snap: S) => {
    try {
      next(snap);
    } catch (err) {
      reportError(err);
    }
  };

  const requireCallback = (next: unknown) => {
    if (typeof next !== "function") throw new TypeError("onSnapshot needs a callback");
  };

  function docRef(path: string): FolioDocumentRef {
    return Object.freeze({
      id: path.slice(path.lastIndexOf("/") + 1),
      path,
      get: async () => {
        const answer = await readDoc(path);
        return docSnapshot(answer.id, answer.exists ? answer.data : undefined);
      },
      set: async (data: FolioDocumentData) => {
        await call("db", "set", [{ path, data }]);
      },
      update: async (data: FolioDocumentData) => {
        await call("db", "update", [{ path, data }]);
      },
      delete: async () => {
        await call("db", "delete", [{ path }]);
      },
      acquire: (options: FolioAcquireOptions) =>
        call("db", "acquire", [{ path, holder: options?.holder, ttlMs: options?.ttlMs, data: options?.data }]) as Promise<FolioAcquireResult>,
      onSnapshot: (next: (snap: FolioDocumentSnapshot) => void, error?: FolioErrorCallback): FolioUnsubscribe => {
        requireCallback(next);
        let last: { json: string | null; snap: FolioDocumentSnapshot } | undefined;
        return subscribe(() => readDoc(path), (answer) => {
          const json = answer.exists ? JSON.stringify(answer.data) : null;
          if (last !== undefined && last.json === json) return; // nothing changed: nothing to tell
          last = { json, snap: docSnapshot(answer.id, answer.exists ? answer.data : undefined) };
          tell(next, last.snap);
        }, (changed) => changed === path, error);
      },
      collection: (sub: string) => collectionRef(checked(`${path}/${segment(sub, "a collection path")}`, "collection")),
    });
  }

  function queryOf(path: string, spec: Spec): FolioQuery {
    const refine = (more: Partial<Spec>) => Object.freeze(queryOf(path, { ...spec, ...more }));
    return {
      // The bridge's JSON step would turn undefined into null, a different filter; refuse it here.
      where: (field: string, op: string, value: unknown) => {
        if (value === undefined) throw new TypeError("where needs a value; undefined is not one (use null to match null)");
        return refine({ where: [...spec.where, [field, op, value]] });
      },
      orderBy: (field: string, dir: string = "asc") =>
        refine(spec.orderBy === undefined ? { orderBy: [field, dir] } : { problem: "a query takes at most one orderBy" }),
      limit: (n: number) => refine({ limit: n }),
      get: async () => {
        const docs = (await readQuery(path, spec)).map((row) => docSnapshot(row.id, row.data));
        return querySnapshot(docs, changesBetween([], docs));
      },
      onSnapshot: (next: (snap: FolioQuerySnapshot) => void, error?: FolioErrorCallback): FolioUnsubscribe => {
        requireCallback(next);
        // A document whose body did not change keeps its snapshot object from one delivery to the next.
        let known = new Map<string, { json: string; snap: FolioDocumentSnapshot }>();
        let last: FolioDocumentSnapshot[] | null = null;
        return subscribe(() => readQuery(path, spec), (rows) => {
          const seen = new Map<string, { json: string; snap: FolioDocumentSnapshot }>();
          const docs = rows.map((row) => {
            const json = JSON.stringify(row.data);
            const was = known.get(row.id);
            const entry = was !== undefined && was.json === json ? was : { json, snap: docSnapshot(row.id, row.data) };
            seen.set(row.id, entry);
            return entry.snap;
          });
          const before = last;
          if (before !== null && before.length === docs.length && docs.every((d, i) => d === before[i])) return; // nothing changed
          known = seen;
          last = docs;
          tell(next, querySnapshot(docs, changesBetween(before ?? [], docs)));
        }, (changed) => parentOf(changed) === path, error);
      },
    };
  }

  function collectionRef(path: string): FolioCollectionRef {
    const doc = (id?: string) => docRef(checked(`${path}/${id === undefined ? randomBase62(ID_LENGTH) : segment(id, "a document id")}`, "document"));
    return Object.freeze({
      ...queryOf(path, { where: [] }),
      path,
      doc,
      add: async (data: FolioDocumentData) => {
        const ref = doc();
        await ref.set(data);
        return ref;
      },
    });
  }

  return {
    doc: (path: string) => docRef(checked(path, "document")),
    collection: (path: string) => collectionRef(checked(path, "collection")),
  };
}
