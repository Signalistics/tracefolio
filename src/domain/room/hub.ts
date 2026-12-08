// Domain: in-memory ephemeral room hub per TraceFolio server instance. Owns active WebSocket peer
// sessions, lobby + named sub-rooms, presence state, server-stamped sender identity, topic-level
// authorization, rate limiting, and live revocation on access/version/account changes. Zero SQLite
// persistence: closing a view or stopping the server clears everything.
import type { Database } from "bun:sqlite";
import type { Config } from "../../config";
import { atLeast, levelFor, type Level } from "../access";
import { getVersion } from "../artifacts";
import { configOf, declares } from "../capabilities";
import { onChange, onPersonChange, type ChangeEvent, type PersonEvent } from "../changes";
import { withCurrentGroups, type Viewer } from "../identity";
import { randomBase62 } from "../ids";
import { scopesFor, viewerIdOf } from "../people";
import { isObject } from "../values";
import {
  ROOM_LIMITS, jsonPayloadProblem, mergePresence, requiredTopicLevel, roomNameProblem, topicProblem,
} from "./rules";

export type RoomSocket = {
  send(data: string): void;
  close(code?: number, reason?: string): void;
};

export type RoomPeerMeta = {
  artifactId: string;
  version: number;
  viewer: Extract<Viewer, { kind: "user" }>;
  level: Level;
  reconnectToken?: string | null;
};

export type PeerWire = {
  peer: string;
  by: string | null;
  isMe: boolean;
  sameTab: boolean;
  kind: "viewer";
  guest: false;
  presence: Record<string, unknown>;
};

type PeerConn = {
  socket: RoomSocket;
  peer: string;
  reconnectToken: string;
  artifactId: string;
  version: number;
  viewer: Extract<Viewer, { kind: "user" }>;
  person: string;
  session: string | undefined;
  level: Level;
  userId: string | null;
  lobbyPresence: Record<string, unknown>;
  rooms: Map<string, Record<string, unknown>>; // joined named room -> that room's presence
  tokens: number;
  lastRefill: number;
  closed: boolean;
};

type SavedToken = { peer: string; artifactId: string; person: string; expiresAt: number };

const TOKEN_TTL_MS = 5 * 60_000;
const MAX_SAVED_TOKENS = 4096;

export type RoomHub = {
  open(socket: RoomSocket, meta: RoomPeerMeta): void;
  message(socket: RoomSocket, raw: string | Uint8Array): void;
  close(socket: RoomSocket): void;
  peerCount(artifactId?: string): number;
  stop(): void;
};

export function createRoomHub(db: Database, cfg: Config): RoomHub {
  const bySocket = new Map<RoomSocket, PeerConn>();
  const lobbies = new Map<string, Set<PeerConn>>(); // artifactId -> peers in lobby
  const namedRooms = new Map<string, Map<string, Set<PeerConn>>>(); // artifactId -> (roomName -> peers)
  const savedTokens = new Map<string, SavedToken>();
  let stopped = false;

  const safeSend = (conn: PeerConn, msg: unknown) => {
    if (conn.closed) return;
    try {
      conn.socket.send(JSON.stringify(msg));
    } catch {
      removeConn(conn);
    }
  };

  const userIdForConn = (artifactId: string, viewer: Viewer): string | null =>
    scopesFor(db, artifactId) !== null ? viewerIdOf(cfg, artifactId, viewer) : null;

  const peerWire = (sender: PeerConn, recipient: PeerConn, presence: Record<string, unknown>): PeerWire => ({
    peer: sender.peer,
    by: sender.userId,
    isMe: sender.person === recipient.person,
    sameTab: sender.peer === recipient.peer,
    kind: "viewer",
    guest: false,
    presence,
  });

  const senderFields = (sender: PeerConn, recipient: PeerConn) => ({
    peer: sender.peer,
    by: sender.userId,
    isMe: sender.person === recipient.person,
    sameTab: sender.peer === recipient.peer,
    kind: "viewer" as const,
    guest: false as const,
  });

  function snapshotFor(members: Set<PeerConn>, recipient: PeerConn, presenceOf: (c: PeerConn) => Record<string, unknown>): PeerWire[] {
    const out: PeerWire[] = [];
    // Always include recipient first if present, then up to maxPeersSnapshot others.
    if (members.has(recipient)) out.push(peerWire(recipient, recipient, presenceOf(recipient)));
    for (const member of members) {
      if (member === recipient) continue;
      if (out.length >= ROOM_LIMITS.maxPeersSnapshot) break;
      out.push(peerWire(member, recipient, presenceOf(member)));
    }
    return out;
  }

  function pruneTokens(now: number) {
    for (const [token, info] of savedTokens) {
      if (info.expiresAt <= now) savedTokens.delete(token);
    }
    while (savedTokens.size > MAX_SAVED_TOKENS) {
      const oldest = savedTokens.keys().next().value;
      if (oldest === undefined) break;
      savedTokens.delete(oldest);
    }
  }

  function consumeRate(conn: PeerConn): boolean {
    const now = Date.now();
    const elapsed = Math.max(0, (now - conn.lastRefill) / 1000);
    conn.lastRefill = now;
    conn.tokens = Math.min(ROOM_LIMITS.rateBurst, conn.tokens + elapsed * ROOM_LIMITS.ratePerSec);
    if (conn.tokens < 1) return false;
    conn.tokens -= 1;
    return true;
  }

  function roomMembers(artifactId: string, room: string | null): Set<PeerConn> | undefined {
    if (room === null) return lobbies.get(artifactId);
    return namedRooms.get(artifactId)?.get(room);
  }

  function leaveNamed(conn: PeerConn, name: string) {
    if (!conn.rooms.has(name)) return;
    conn.rooms.delete(name);
    const byName = namedRooms.get(conn.artifactId);
    const set = byName?.get(name);
    if (!set) return;
    set.delete(conn);
    for (const other of set) safeSend(other, { type: "peer_left", room: name, peer: conn.peer });
    if (set.size === 0) byName!.delete(name);
    if (byName!.size === 0) namedRooms.delete(conn.artifactId);
  }

  function removeConn(conn: PeerConn) {
    if (conn.closed) return;
    conn.closed = true;
    bySocket.delete(conn.socket);
    // Leave every named room first.
    for (const name of [...conn.rooms.keys()]) leaveNamed(conn, name);
    // Leave lobby.
    const lobby = lobbies.get(conn.artifactId);
    if (lobby) {
      lobby.delete(conn);
      for (const other of lobby) safeSend(other, { type: "peer_left", room: null, peer: conn.peer });
      if (lobby.size === 0) lobbies.delete(conn.artifactId);
    }
    // Refresh token TTL so a brief transient disconnect can reclaim the same peer id.
    const existing = savedTokens.get(conn.reconnectToken);
    if (existing) existing.expiresAt = Date.now() + TOKEN_TTL_MS;
  }

  function revokeConn(conn: PeerConn, message = "access to this room was withdrawn") {
    if (conn.closed) return;
    savedTokens.delete(conn.reconnectToken);
    safeSend(conn, { type: "revoked", code: "revoked", message });
    removeConn(conn);
    try {
      conn.socket.close(4003, "revoked");
    } catch {
      // already closed
    }
  }

  function recheckConn(conn: PeerConn) {
    if (conn.closed) return;
    const currentViewer = withCurrentGroups(conn.viewer, cfg, db);
    const level = levelFor(db, currentViewer, conn.artifactId);
    const currentCaps = getVersion(db, conn.artifactId)?.capabilities ?? null;
    if (level === null || !declares(currentCaps, "room")) {
      revokeConn(conn);
      return;
    }
    conn.level = level;
    conn.userId = userIdForConn(conn.artifactId, conn.viewer);
  }

  const unsubChange = onChange((artifactId: string, e: ChangeEvent) => {
    if (stopped) return;
    if (e.type !== "access" && e.type !== "version") return;
    const lobby = lobbies.get(artifactId);
    if (!lobby) return;
    for (const conn of [...lobby]) recheckConn(conn);
  });

  const unsubPerson = onPersonChange((e: PersonEvent) => {
    if (stopped) return;
    for (const conn of [...bySocket.values()]) {
      if (e.type === "disabled" && conn.person === e.name) revokeConn(conn);
      else if (e.type === "session-ended" && conn.session !== undefined && conn.session === e.session) revokeConn(conn);
      else if (e.type === "groups-changed" && conn.person === e.name) recheckConn(conn);
    }
  });

  function sendError(conn: PeerConn, reqId: unknown, code: string, message: string) {
    safeSend(conn, {
      type: "error",
      ...(typeof reqId === "string" ? { reqId } : {}),
      code,
      message,
    });
  }

  function sendAck(conn: PeerConn, reqId: unknown) {
    if (typeof reqId === "string") safeSend(conn, { type: "ack", reqId });
  }

  function handleEmit(conn: PeerConn, msg: Record<string, unknown>) {
    const reqId = msg.reqId;
    const room = msg.room === undefined || msg.room === null ? null : msg.room;
    if (room !== null && (typeof room !== "string" || !conn.rooms.has(room))) {
      return sendError(conn, reqId, "invalid_argument", `not joined to room ${JSON.stringify(room)}`);
    }
    const topicErr = topicProblem(msg.topic);
    if (topicErr !== null) return sendError(conn, reqId, "invalid_argument", topicErr);
    const topic = msg.topic as string;
    const dataErr = jsonPayloadProblem(msg.data, { optional: true });
    if (dataErr !== null) return sendError(conn, reqId, "invalid_argument", dataErr);

    const currentCaps = getVersion(db, conn.artifactId)?.capabilities ?? null;
    if (!declares(currentCaps, "room")) return revokeConn(conn);
    const need = requiredTopicLevel(configOf(currentCaps, "room"), topic);
    if (!atLeast(conn.level, need)) {
      return sendError(conn, reqId, "not_permitted", `sending on topic "${topic}" requires ${need} access`);
    }

    if (!consumeRate(conn)) {
      // Rate budget exceeded: drop the moment silently and resolve the caller's hand-off.
      return sendAck(conn, reqId);
    }

    const members = roomMembers(conn.artifactId, room);
    if (members) {
      const hasData = Object.hasOwn(msg, "data") && msg.data !== undefined;
      for (const recipient of members) {
        safeSend(recipient, {
          type: "event",
          room,
          topic,
          ...(hasData ? { data: msg.data } : {}),
          ...senderFields(conn, recipient),
        });
      }
    }
    sendAck(conn, reqId);
  }

  function handlePresence(conn: PeerConn, msg: Record<string, unknown>) {
    const reqId = msg.reqId;
    const room = msg.room === undefined || msg.room === null ? null : msg.room;
    if (room !== null && (typeof room !== "string" || !conn.rooms.has(room))) {
      return sendError(conn, reqId, "invalid_argument", `not joined to room ${JSON.stringify(room)}`);
    }
    if (!isObject(msg.patch)) return sendError(conn, reqId, "invalid_argument", "presence patch must be a plain object");
    const base = room === null ? conn.lobbyPresence : conn.rooms.get(room)!;
    const merged = mergePresence(base, msg.patch);
    if (!merged.ok) return sendError(conn, reqId, "invalid_argument", merged.message);

    if (room === null) conn.lobbyPresence = merged.next;
    else conn.rooms.set(room, merged.next);

    if (consumeRate(conn)) {
      const members = roomMembers(conn.artifactId, room);
      if (members) {
        for (const recipient of members) {
          safeSend(recipient, { type: "peer_updated", room, peer: peerWire(conn, recipient, merged.next) });
        }
      }
    }
    sendAck(conn, reqId);
  }

  function handleJoin(conn: PeerConn, msg: Record<string, unknown>) {
    const reqId = msg.reqId;
    const nameErr = roomNameProblem(msg.name);
    if (nameErr !== null) return sendError(conn, reqId, "invalid_argument", nameErr);
    const name = msg.name as string;

    if (conn.rooms.has(name)) {
      const set = namedRooms.get(conn.artifactId)?.get(name) ?? new Set([conn]);
      safeSend(conn, {
        type: "joined",
        ...(typeof reqId === "string" ? { reqId } : {}),
        name,
        peers: snapshotFor(set, conn, (c) => c.rooms.get(name) ?? {}),
      });
      return;
    }

    if (conn.rooms.size >= ROOM_LIMITS.maxRoomsPerPeer) {
      return sendError(conn, reqId, "limit_reached", `a view may join at most ${ROOM_LIMITS.maxRoomsPerPeer} named rooms at once`);
    }

    conn.rooms.set(name, {});
    let byName = namedRooms.get(conn.artifactId);
    if (!byName) {
      byName = new Map();
      namedRooms.set(conn.artifactId, byName);
    }
    let set = byName.get(name);
    if (!set) {
      set = new Set();
      byName.set(name, set);
    }
    for (const existing of set) {
      safeSend(existing, { type: "peer_joined", room: name, peer: peerWire(conn, existing, {}) });
    }
    set.add(conn);
    safeSend(conn, {
      type: "joined",
      ...(typeof reqId === "string" ? { reqId } : {}),
      name,
      peers: snapshotFor(set, conn, (c) => c.rooms.get(name) ?? {}),
    });
  }

  function handleLeave(conn: PeerConn, msg: Record<string, unknown>) {
    const reqId = msg.reqId;
    const nameErr = roomNameProblem(msg.name);
    if (nameErr !== null) return sendError(conn, reqId, "invalid_argument", nameErr);
    const name = msg.name as string;
    leaveNamed(conn, name);
    safeSend(conn, { type: "left", ...(typeof reqId === "string" ? { reqId } : {}), name });
  }

  return {
    open(socket: RoomSocket, meta: RoomPeerMeta) {
      if (stopped) {
        try { socket.close(1001, "shutting down"); } catch {}
        return;
      }
      const now = Date.now();
      pruneTokens(now);

      let peer: string | null = null;
      let reconnectToken: string | null = null;
      if (typeof meta.reconnectToken === "string" && meta.reconnectToken !== "") {
        const saved = savedTokens.get(meta.reconnectToken);
        if (saved && saved.artifactId === meta.artifactId && saved.person === meta.viewer.name && saved.expiresAt > now) {
          peer = saved.peer;
          reconnectToken = meta.reconnectToken;
          saved.expiresAt = now + TOKEN_TTL_MS;
        }
      }
      if (peer === null || reconnectToken === null) {
        peer = randomBase62(16);
        reconnectToken = randomBase62(32);
        savedTokens.set(reconnectToken, { peer, artifactId: meta.artifactId, person: meta.viewer.name, expiresAt: now + TOKEN_TTL_MS });
      }

      // If an older connection for the exact same peer is still hanging open, evict it first.
      const lobbyExisting = lobbies.get(meta.artifactId);
      if (lobbyExisting) {
        for (const old of [...lobbyExisting]) {
          if (old.peer === peer) {
            removeConn(old);
            try { old.socket.close(1000, "replaced"); } catch {}
          }
        }
      }

      const conn: PeerConn = {
        socket,
        peer,
        reconnectToken,
        artifactId: meta.artifactId,
        version: meta.version,
        viewer: meta.viewer,
        person: meta.viewer.name,
        session: meta.viewer.session,
        level: meta.level,
        userId: userIdForConn(meta.artifactId, meta.viewer),
        lobbyPresence: {},
        rooms: new Map(),
        tokens: ROOM_LIMITS.rateBurst,
        lastRefill: now,
        closed: false,
      };
      bySocket.set(socket, conn);

      let lobby = lobbies.get(meta.artifactId);
      if (!lobby) {
        lobby = new Set();
        lobbies.set(meta.artifactId, lobby);
      }
      for (const existing of lobby) {
        safeSend(existing, { type: "peer_joined", room: null, peer: peerWire(conn, existing, conn.lobbyPresence) });
      }
      lobby.add(conn);
      safeSend(conn, {
        type: "welcome",
        peer: conn.peer,
        reconnectToken: conn.reconnectToken,
        peers: snapshotFor(lobby, conn, (c) => c.lobbyPresence),
      });
    },

    message(socket: RoomSocket, raw: string | Uint8Array) {
      const conn = bySocket.get(socket);
      if (!conn || conn.closed) return;
      const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
      let msg: unknown;
      try {
        msg = JSON.parse(text);
      } catch {
        return sendError(conn, undefined, "invalid_argument", "frame must be valid JSON");
      }
      if (!isObject(msg) || typeof msg.type !== "string") {
        return sendError(conn, undefined, "invalid_argument", "frame must be an object with a string type");
      }
      switch (msg.type) {
        case "ping":
          safeSend(conn, { type: "pong" });
          return;
        case "emit":
          handleEmit(conn, msg);
          return;
        case "presence":
          handlePresence(conn, msg);
          return;
        case "join":
          handleJoin(conn, msg);
          return;
        case "leave":
          handleLeave(conn, msg);
          return;
        default:
          sendError(conn, msg.reqId, "invalid_argument", `unknown frame type ${JSON.stringify(msg.type)}`);
      }
    },

    close(socket: RoomSocket) {
      const conn = bySocket.get(socket);
      if (conn) removeConn(conn);
    },

    peerCount(artifactId?: string): number {
      if (artifactId === undefined) return bySocket.size;
      return lobbies.get(artifactId)?.size ?? 0;
    },

    stop() {
      if (stopped) return;
      stopped = true;
      unsubChange();
      unsubPerson();
      for (const conn of [...bySocket.values()]) {
        conn.closed = true;
        try { conn.socket.close(1001, "server stopping"); } catch {}
      }
      bySocket.clear();
      lobbies.clear();
      namedRooms.clear();
      savedTokens.clear();
    },
  };
}
