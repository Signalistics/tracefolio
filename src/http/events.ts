// HTTP: the event stream a viewer shell follows for one open view (GET /api/artifacts/:id/events).
// It relays the in-process change feed (domain/changes) as server-sent events, each filtered for the
// viewer who opened it: `version` for a new version, `db` naming only the documents this viewer may
// read under the rules in force (domain/db: the current version's, whichever version the stream was
// opened for, and none at all when the current version declares no db), `comments` naming a thread that
// changed (or went) and `comment-text` carrying more of a model's answer, both while the viewer's level
// now lets them read comments, a `: ping` comment so proxies keep
// the connection, and `revoked`, which ends the stream, once the viewer can no longer view: access to
// the artifact went (a sharing change, or a builtin-mode user leaving the group that granted it), the
// account it acts as was disabled, or the sign-in session it was opened under ended.
import type { Database } from "bun:sqlite";
import type { Config } from "../config";
import { ACTION_LEVELS, actingUser, atLeast, levelFor, ownerOf, type Level } from "../domain/access";
import { getVersion } from "../domain/artifacts";
import { configOf } from "../domain/capabilities";
import { onChange, onPersonChange, type ChangeEvent, type PersonEvent } from "../domain/changes";
import { mayReadComments } from "../domain/comments";
import { checkStoredRules, readableInForce } from "../domain/db";
import { dbSubject } from "../domain/db/subject";
import { withCurrentGroups, type Viewer } from "../domain/identity";

const PING_MS = 25_000;

export type StreamSubject = { artifactId: string; viewer: Viewer; level: Level; v: number };

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

// The caller has established that the viewer may view the artifact and that version `v` exists.
// The stream unsubscribes and stops pinging when it ends: on revoke, or when the client goes away.
export function eventStream(db: Database, cfg: Config, subject: StreamSubject, signal: AbortSignal): Response {
  const { artifactId, viewer, v } = subject;
  checkStoredRules(db, artifactId); // refuse up front, before any event depends on them
  // The viewer's level now, and the db reader built on it: both follow every recheck.
  let level = subject.level;
  let reader = dbSubject(cfg, artifactId, viewer, level);
  const encoder = new TextEncoder();
  let stop = () => {};

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let ended = false;
      const send = (text: string) => {
        if (ended) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          stop(); // the client is gone
        }
      };
      const end = () => {
        stop();
        try {
          controller.close();
        } catch {
          // already closed by the client
        }
      };

      const revoke = () => {
        send(frame("revoked", {}));
        end();
      };

      // Who may see the artifact, or which groups the viewer is in, may have changed: re-ask the
      // viewer's level with the groups that hold now, and end the stream if it is gone.
      const recheck = () => {
        const current = withCurrentGroups(viewer, cfg, db);
        const now = levelFor(db, current, artifactId);
        if (now === null) {
          revoke();
          return;
        }
        level = now;
        reader = dbSubject(cfg, artifactId, current, level);
      };

      const relay = (e: ChangeEvent) => {
        switch (e.type) {
          case "version":
            send(frame("version", { n: e.n, author: e.author }));
            return;
          case "db": {
            const readable = readableInForce(db, artifactId, reader, e.paths);
            if (readable.length > 0) send(frame("db", { paths: readable }));
            return;
          }
          case "comments":
            if (mayReadComments(level)) send(frame("comments", e.gone ? { thread: e.thread, gone: true } : { thread: e.thread }));
            return;
          case "comment-text":
            if (mayReadComments(level)) send(frame("comment-text", { thread: e.thread, comment: e.comment, at: e.at, text: e.text }));
            return;
          case "access":
            recheck();
            return;
          case "consent":
            if (viewer.kind === "user" && e.viewer === viewer.name) {
              send(frame("consent", { capability: e.capability, state: e.state }));
            }
            return;
          case "asset": {
            // If interact upload is enabled, isolate contributor-uploaded asset IDs to the uploader,
            // editors/owner, or assets uploaded by the artifact owner (never leaking another contributor's ID).
            const interactUpload = configOf(getVersion(db, artifactId, undefined)?.capabilities ?? null, "assets")?.upload === "interact";
            if (
              !interactUpload ||
              atLeast(level, ACTION_LEVELS["assets.write"]) ||
              actingUser(viewer) === e.uploader ||
              e.uploader === ownerOf(db, artifactId)
            ) {
              send(frame("asset", { assetId: e.assetId, status: e.status }));
            }
            return;
          }
        }
      };

      // A failure ends the stream: nothing is sent that was not checked.
      const guarded = (fn: () => void) => {
        try {
          fn();
        } catch (err) {
          console.error("event stream failed:", err);
          end();
        }
      };
      const unsubscribe = onChange((changed, e) => {
        if (changed !== artifactId || ended) return;
        guarded(() => relay(e));
      });
      // The account it acts as was disabled (an agent's too), or the session it was opened under
      // ended: the stream ends. The user's groups changed: their level is asked again.
      const session = viewer.kind === "user" ? viewer.session : undefined;
      const onPerson = (e: PersonEvent) => {
        switch (e.type) {
          case "disabled":
            if (e.name === actingUser(viewer)) revoke();
            return;
          case "session-ended":
            if (session !== undefined && e.session === session) revoke();
            return;
          case "groups-changed":
            if (viewer.kind === "user" && e.name === viewer.name) recheck();
            return;
        }
      };
      const unsubscribePerson = onPersonChange((e) => {
        if (!ended) guarded(() => onPerson(e));
      });
      const ping = setInterval(() => send(": ping\n\n"), PING_MS);
      stop = () => {
        if (ended) return;
        ended = true;
        unsubscribe();
        unsubscribePerson();
        clearInterval(ping);
        signal.removeEventListener("abort", stop);
      };
      signal.addEventListener("abort", stop);
      if (signal.aborted) stop();
      send(": open\n\n"); // the headers go out now, so the client knows the stream is up
    },
    cancel() {
      stop();
    },
  });

  return new Response(body, {
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" },
  });
}
