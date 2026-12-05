// In-process change feed: writers announce what changed after it is committed, and the SSE route
// (and anything else that follows live data) subscribes. Nothing here persists; a listener that
// misses an event catches up by reading.

// `access`: who may see the artifact may have changed (a trash, a restore, a new grant set); a
// follower re-asks the viewer's level rather than being told it. `comments`: a thread was started,
// answered, changed or (`gone`) deleted; a follower reads it again to learn what.
export type ChangeEvent =
  | { type: "db"; paths: string[] }
  | { type: "version"; n: number; author: string }
  | { type: "access" }
  | { type: "comments"; thread: string; gone?: true };

// One set of listeners and the way an event reaches them. The write has already committed, so one
// broken listener must not fail it or starve the others.
function feed<A extends unknown[]>(what: string): { on: (fn: (...args: A) => void) => () => void; emit: (...args: A) => void } {
  const listeners = new Set<(...args: A) => void>();
  return {
    on: (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    emit: (...args) => {
      for (const fn of [...listeners]) {
        try {
          fn(...args);
        } catch (err) {
          console.error(`${what} listener failed:`, err);
        }
      }
    },
  };
}

const artifactFeed = feed<[artifactId: string, e: ChangeEvent]>("change");

export function onChange(fn: (artifactId: string, e: ChangeEvent) => void): () => void {
  return artifactFeed.on(fn);
}

export function emitChange(artifactId: string, e: ChangeEvent): void {
  artifactFeed.emit(artifactId, e);
}

// Person-keyed: what changes a person's live views without touching any artifact. `disabled`: the
// account can no longer act, as itself or through its agents. `session-ended`: one sign-in session (by
// its id, the stored hash) is over. `groups-changed`: the account's groups changed, so what its group
// grants reach may have too; a follower re-asks the viewer's level rather than being told it.
export type PersonEvent =
  | { type: "disabled"; name: string }
  | { type: "session-ended"; session: string }
  | { type: "groups-changed"; name: string };

const personFeed = feed<[e: PersonEvent]>("person change");

export function onPersonChange(fn: (e: PersonEvent) => void): () => void {
  return personFeed.on(fn);
}

export function emitPersonChange(e: PersonEvent): void {
  personFeed.emit(e);
}
