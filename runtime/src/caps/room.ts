// The `room` namespace (runtime/types/room.d.ts): ephemeral real-time presence, broadcasts, and
// named sub-rooms per artifact over the shell's lazy per-view WebSocket (src/ui/bridge.js).
// Validation shares the server's own pure grammar (src/domain/room/rules.ts, bundled here: one
// grammar, two callers). Every delivered message, peer, and snapshot is deeply frozen, unchanged
// peer objects preserve `===` identity across deliveries, and `onPeers` coalesces to at most one
// delivery per animation frame.
import {
  ROOM_LIMITS, jsonPayloadProblem, mergePresence, roomNameProblem, topicProblem,
} from "../../../src/domain/room/rules";
import type { Bridge, CallError } from "../bridge";

type RoomError = { code: FolioRoomErrorCode; message: string };

type PeerWire = {
  peer: string;
  by: string | null;
  isMe: boolean;
  sameTab: boolean;
  kind: "viewer" | "agent";
  guest: boolean;
  presence: Record<string, unknown>;
};

type EventWire = {
  type: "event";
  room: string | null;
  topic: string;
  data?: unknown;
  peer: string;
  by: string | null;
  isMe: boolean;
  sameTab: boolean;
  kind: "viewer" | "agent";
  guest: boolean;
};

type PushMessage =
  | { type: "welcome"; peer: string; peers: PeerWire[] }
  | { type: "connection"; connected: boolean }
  | { type: "revoked"; message?: string }
  | EventWire
  | { type: "peer_joined"; room: string | null; peer: PeerWire }
  | { type: "peer_updated"; room: string | null; peer: PeerWire }
  | { type: "peer_left"; room: string | null; peer: string };

type TopicListener = {
  topic: string;
  handler: (msg: FolioRoomMessage) => void;
  onError?: FolioRoomErrorCallback;
  dead: boolean;
};

type PeerListener = {
  handler: (change: FolioPeersChange) => void;
  onError?: FolioRoomErrorCallback;
  lastDelivered: Map<string, FolioRoomPeer>;
  deliveredInitial: boolean;
  dead: boolean;
};

type ConnListener = {
  handler: (connected: boolean) => void;
  onError?: FolioRoomErrorCallback;
  lastDelivered: boolean | null;
  dead: boolean;
};

type PresenceResolver = { resolve: () => void; reject: (err: RoomError) => void };

type Scope = {
  name: string | null; // null = lobby
  peersById: Map<string, { peer: FolioRoomPeer; json: string }>;
  snapshot: readonly FolioRoomPeer[];
  localPresence: Record<string, unknown>;
  pendingPatch: Record<string, unknown> | null;
  pendingResolvers: PresenceResolver[];
  presenceTimer: ReturnType<typeof setTimeout> | undefined;
  lastSendAt: number;
  inFlightPresence: number;
  topicListeners: Map<string, Set<TopicListener>>;
  peerListeners: Set<PeerListener>;
  connListeners: Set<ConnListener>;
  flushScheduled: boolean;
  flushCancel: (() => void) | null;
  joinedOnServer: boolean;
  left: boolean;
  error: RoomError | null;
};

const PRESENCE_INTERVAL_MS = 33; // ~30 Hz coalescing window
const EMPTY_PEERS: readonly FolioRoomPeer[] = Object.freeze([]);
const CLAUDE_UNAVAILABLE: RoomError = {
  code: "claude_unavailable",
  message: "TraceFolio does not have a chat session beside this page",
};

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

// Canonical JSON string with sorted object keys so presence key-order differences never break `===`.
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function toRoomError(err: unknown): RoomError {
  if (err && typeof err === "object" && typeof (err as CallError).code === "string") {
    const e = err as CallError;
    return {
      code: e.code as FolioRoomErrorCode,
      message: typeof e.message === "string" ? e.message : e.code,
    };
  }
  return { code: "upstream_error", message: String((err as Error)?.message ?? err) };
}

function callErrorCallback(onError: FolioRoomErrorCallback | undefined, err: RoomError): void {
  try {
    if (typeof onError === "function") onError(err);
    else reportError(err);
  } catch (thrown) {
    reportError(thrown);
  }
}

function scheduleImmediateError(onError: FolioRoomErrorCallback | undefined, err: RoomError): FolioUnsubscribe {
  let cancelled = false;
  queueMicrotask(() => {
    if (!cancelled) callErrorCallback(onError, err);
  });
  return () => {
    cancelled = true;
  };
}

function makePeer(wire: Omit<PeerWire, "presence">, presence: Record<string, unknown>, updatedAt: number): { peer: FolioRoomPeer; json: string } {
  const cloned = cloneJson(presence);
  const json = canonicalJson(cloned);
  const peer: FolioRoomPeer = Object.freeze({
    peer: wire.peer,
    by: wire.by ?? null,
    isMe: Boolean(wire.isMe),
    sameTab: Boolean(wire.sameTab),
    kind: wire.kind === "agent" ? "agent" : "viewer",
    guest: Boolean(wire.guest),
    presence: deepFreeze(cloned),
    updatedAt,
  });
  return { peer, json };
}

function sameMeta(a: FolioRoomPeer, b: Omit<PeerWire, "presence">): boolean {
  return a.by === (b.by ?? null) && a.isMe === Boolean(b.isMe) && a.sameTab === Boolean(b.sameTab)
    && a.kind === (b.kind === "agent" ? "agent" : "viewer") && a.guest === Boolean(b.guest);
}

function createScope(name: string | null): Scope {
  return {
    name,
    peersById: new Map(),
    snapshot: EMPTY_PEERS,
    localPresence: {},
    pendingPatch: null,
    pendingResolvers: [],
    presenceTimer: undefined,
    lastSendAt: 0,
    inFlightPresence: 0,
    topicListeners: new Map(),
    peerListeners: new Set(),
    connListeners: new Set(),
    flushScheduled: false,
    flushCancel: null,
    joinedOnServer: false,
    left: false,
    error: null,
  };
}

export function room({ call, onPush, onRevoked }: Bridge): FolioRoom {
  const lobby = createScope(null);
  const namedScopes = new Map<string, { scope: Scope; handle: FolioNamedRoom }>();
  const pendingJoins = new Map<string, Promise<FolioNamedRoom>>();
  const connectedWaiters = new Set<{ resolve: () => void; reject: (err: RoomError) => void }>();

  let wsConnected = false;
  let selfMeta: Omit<PeerWire, "presence"> | null = null;
  let terminalError: RoomError | null = null;

  // Client-side rate guard on emit (40/s sustained, burst 80); reports once per page load.
  let emitTokens = ROOM_LIMITS.rateBurst;
  let emitLastRefill = Date.now();
  let warnedRate = false;

  const isScopeConnected = (scope: Scope): boolean =>
    terminalError === null && !scope.left && scope.error === null && wsConnected && scope.joinedOnServer;

  function rebuildSnapshot(scope: Scope): void {
    if (scope.peersById.size === 0) {
      scope.snapshot = EMPTY_PEERS;
      return;
    }
    const list: FolioRoomPeer[] = [];
    for (const entry of scope.peersById.values()) list.push(entry.peer);
    scope.snapshot = Object.freeze(list);
  }

  function upsertPeer(scope: Scope, wire: PeerWire, overridePresence?: Record<string, unknown>): boolean {
    const presence = overridePresence ?? wire.presence;
    const json = canonicalJson(presence);
    const existing = scope.peersById.get(wire.peer);
    if (existing && existing.json === json && sameMeta(existing.peer, wire)) {
      return false;
    }
    const entry = makePeer(wire, presence, Date.now());
    scope.peersById.set(wire.peer, entry);
    return true;
  }

  function applySnapshot(scope: Scope, wires: PeerWire[]): void {
    const next = new Map<string, { peer: FolioRoomPeer; json: string }>();
    const hasLocal = Object.keys(scope.localPresence).length > 0;
    let changed = wires.length !== scope.peersById.size;
    for (const wire of wires) {
      const isSelf = wire.sameTab || (selfMeta !== null && wire.peer === selfMeta.peer);
      const presence = isSelf && hasLocal ? scope.localPresence : wire.presence;
      const json = canonicalJson(presence);
      const existing = scope.peersById.get(wire.peer);
      if (existing && existing.json === json && sameMeta(existing.peer, wire)) {
        next.set(wire.peer, existing);
      } else {
        next.set(wire.peer, makePeer(wire, presence, Date.now()));
        changed = true;
      }
    }
    if (!changed) {
      for (const id of scope.peersById.keys()) {
        if (!next.has(id)) {
          changed = true;
          break;
        }
      }
    }
    if (changed) {
      scope.peersById = next;
      rebuildSnapshot(scope);
      schedulePeersFlush(scope);
    }
  }

  function dropRemotePeers(scope: Scope): void {
    let changed = false;
    for (const [id, entry] of [...scope.peersById.entries()]) {
      if (!entry.peer.sameTab) {
        scope.peersById.delete(id);
        changed = true;
      }
    }
    if (changed) {
      rebuildSnapshot(scope);
      schedulePeersFlush(scope);
    }
  }

  function flushPeers(scope: Scope): void {
    scope.flushScheduled = false;
    scope.flushCancel = null;
    if (scope.left || scope.error !== null || terminalError !== null) return;
    for (const listener of [...scope.peerListeners]) {
      if (listener.dead || scope.left || scope.error !== null || terminalError !== null) continue;
      const peers = scope.snapshot; // re-read per listener so reentrant presence() keeps change.peers === room.peers()
      const joined: FolioRoomPeer[] = [];
      const updated: FolioRoomPeer[] = [];
      const currentIds = new Set<string>();
      for (const p of peers) {
        currentIds.add(p.peer);
        const prev = listener.lastDelivered.get(p.peer);
        if (prev === undefined) joined.push(p);
        else if (prev !== p) updated.push(p);
      }
      const left: FolioRoomPeer[] = [];
      for (const [id, prev] of listener.lastDelivered) {
        if (!currentIds.has(id)) left.push(prev);
      }
      if (listener.deliveredInitial && joined.length === 0 && left.length === 0 && updated.length === 0) continue;
      listener.deliveredInitial = true;
      const nextDelivered = new Map<string, FolioRoomPeer>();
      for (const p of peers) nextDelivered.set(p.peer, p);
      listener.lastDelivered = nextDelivered;
      const change: FolioPeersChange = Object.freeze({
        peers,
        joined: Object.freeze(joined),
        left: Object.freeze(left),
        updated: Object.freeze(updated),
      });
      try {
        listener.handler(change);
      } catch (err) {
        reportError(err);
      }
    }
  }

  function schedulePeersFlush(scope: Scope): void {
    if (scope.flushScheduled || scope.peerListeners.size === 0 || scope.left || scope.error !== null || terminalError !== null) return;
    scope.flushScheduled = true;
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    if (!hidden && typeof requestAnimationFrame === "function") {
      const id = requestAnimationFrame(() => flushPeers(scope));
      scope.flushCancel = () => cancelAnimationFrame(id);
    } else {
      const id = setTimeout(() => flushPeers(scope), 16);
      scope.flushCancel = () => clearTimeout(id);
    }
  }

  function notifyConnection(scope: Scope, state: boolean): void {
    for (const listener of [...scope.connListeners]) {
      if (listener.dead || listener.lastDelivered === state) continue;
      listener.lastDelivered = state;
      try {
        listener.handler(state);
      } catch (err) {
        reportError(err);
      }
    }
  }

  function clearScopeTimers(scope: Scope): void {
    if (scope.presenceTimer !== undefined) {
      clearTimeout(scope.presenceTimer);
      scope.presenceTimer = undefined;
    }
    scope.flushCancel?.();
    scope.flushCancel = null;
    scope.flushScheduled = false;
  }

  function terminateScope(scope: Scope, err: RoomError): void {
    if (scope.error !== null || scope.left) return;
    scope.error = err;
    scope.joinedOnServer = false;
    clearScopeTimers(scope);
    scope.peersById.clear();
    scope.snapshot = EMPTY_PEERS;

    const resolvers = scope.pendingResolvers;
    scope.pendingResolvers = [];
    scope.pendingPatch = null;
    for (const r of resolvers) r.reject(err);

    const topics = [...scope.topicListeners.values()].flatMap((set) => [...set]);
    scope.topicListeners.clear();
    const peerLs = [...scope.peerListeners];
    scope.peerListeners.clear();
    const connLs = [...scope.connListeners];
    scope.connListeners.clear();

    for (const l of topics) {
      if (!l.dead) {
        l.dead = true;
        callErrorCallback(l.onError, err);
      }
    }
    for (const l of peerLs) {
      if (!l.dead) {
        l.dead = true;
        callErrorCallback(l.onError, err);
      }
    }
    for (const l of connLs) {
      if (!l.dead) {
        l.dead = true;
        callErrorCallback(l.onError, err);
      }
    }
  }

  function revokeAll(message = "this view's access was withdrawn"): void {
    if (terminalError !== null) return;
    const err: RoomError = { code: "revoked", message };
    terminalError = err;
    wsConnected = false;

    const waiters = [...connectedWaiters];
    connectedWaiters.clear();
    for (const w of waiters) w.reject(err);

    terminateScope(lobby, err);
    for (const { scope } of namedScopes.values()) terminateScope(scope, err);
    namedScopes.clear();
    pendingJoins.clear();
  }

  function waitConnected(): Promise<void> {
    if (terminalError !== null) return Promise.reject(terminalError);
    if (wsConnected) return Promise.resolve();
    return new Promise((resolve, reject) => {
      connectedWaiters.add({ resolve, reject });
    });
  }

  function sendPendingPresence(scope: Scope): void {
    const patch = scope.pendingPatch;
    const resolvers = scope.pendingResolvers;
    scope.pendingPatch = null;
    scope.pendingResolvers = [];
    if (patch === null) {
      for (const r of resolvers) r.resolve();
      return;
    }
    if (scope.error !== null) {
      for (const r of resolvers) r.reject(scope.error);
      return;
    }
    if (scope.left || !isScopeConnected(scope)) {
      for (const r of resolvers) r.resolve();
      return;
    }
    scope.lastSendAt = Date.now();
    scope.inFlightPresence++;
    call("room", "presence", [scope.name, patch]).then(
      () => {
        scope.inFlightPresence--;
        for (const r of resolvers) r.resolve();
      },
      (rawErr) => {
        scope.inFlightPresence--;
        const err = toRoomError(rawErr);
        if (err.code === "revoked") {
          revokeAll(err.message);
          for (const r of resolvers) r.reject(err);
        } else if (err.code === "upstream_error") {
          // Transient transport drop: localPresence will re-assert on reconnect.
          for (const r of resolvers) r.resolve();
        } else {
          for (const r of resolvers) r.reject(err);
        }
      },
    );
  }

  function reassertPresence(scope: Scope): void {
    if (Object.keys(scope.localPresence).length === 0 || !isScopeConnected(scope)) return;
    const patch = cloneJson(scope.localPresence);
    scope.inFlightPresence++;
    call("room", "presence", [scope.name, patch]).then(
      () => {
        scope.inFlightPresence--;
      },
      (rawErr) => {
        scope.inFlightPresence--;
        const err = toRoomError(rawErr);
        if (err.code === "revoked") revokeAll(err.message);
      },
    );
  }

  function consumeEmitRate(): boolean {
    const now = Date.now();
    const elapsed = Math.max(0, (now - emitLastRefill) / 1000);
    emitLastRefill = now;
    emitTokens = Math.min(ROOM_LIMITS.rateBurst, emitTokens + elapsed * ROOM_LIMITS.ratePerSec);
    if (emitTokens < 1) {
      if (!warnedRate) {
        warnedRate = true;
        reportError(new Error(`room.emit rate limit exceeded (${ROOM_LIMITS.ratePerSec}/s, burst ${ROOM_LIMITS.rateBurst}); excess messages are dropped`));
      }
      return false;
    }
    emitTokens -= 1;
    return true;
  }

  function scopeByName(name: string | null): Scope | undefined {
    if (name === null) return lobby;
    return namedScopes.get(name)?.scope;
  }

  function scopeMethods(scope: Scope) {
    const leftError = (): RoomError => ({ code: "invalid_argument", message: `room "${scope.name}" has been left` });

    const emit = async (topic: string, data?: unknown): Promise<void> => {
      if (terminalError !== null) throw terminalError;
      if (scope.left) throw leftError();
      if (scope.error !== null) throw scope.error;
      const tErr = topicProblem(topic);
      if (tErr !== null) throw { code: "invalid_argument", message: tErr } satisfies RoomError;
      const dErr = jsonPayloadProblem(data, { optional: true });
      if (dErr !== null) throw { code: "invalid_argument", message: dErr } satisfies RoomError;
      if (!isScopeConnected(scope)) return;
      if (!consumeEmitRate()) return;
      try {
        await call("room", "emit", data === undefined ? [scope.name, topic] : [scope.name, topic, data]);
      } catch (rawErr) {
        const err = toRoomError(rawErr);
        if (err.code === "revoked") {
          revokeAll(err.message);
          throw err;
        }
        if (err.code === "upstream_error") return;
        throw err;
      }
    };

    const on = (topic: string, handler: (msg: FolioRoomMessage) => void, onError?: FolioRoomErrorCallback): FolioUnsubscribe => {
      if (typeof handler !== "function") throw new TypeError("room.on handler must be a function");
      if (terminalError !== null) return scheduleImmediateError(onError, terminalError);
      if (scope.left) return scheduleImmediateError(onError, leftError());
      if (scope.error !== null) return scheduleImmediateError(onError, scope.error);
      const tErr = topicProblem(topic);
      if (tErr !== null) return scheduleImmediateError(onError, { code: "invalid_argument", message: tErr });
      const listener: TopicListener = { topic, handler, onError, dead: false };
      let set = scope.topicListeners.get(topic);
      if (!set) scope.topicListeners.set(topic, (set = new Set()));
      set.add(listener);
      return () => {
        if (listener.dead) return;
        listener.dead = true;
        set!.delete(listener);
        if (set!.size === 0) scope.topicListeners.delete(topic);
      };
    };

    const presence = (patch: Record<string, unknown>): Promise<void> => {
      if (terminalError !== null) return Promise.reject(terminalError);
      if (scope.left) return Promise.reject(leftError());
      if (scope.error !== null) return Promise.reject(scope.error);
      const merged = mergePresence(scope.localPresence, patch);
      if (!merged.ok) return Promise.reject({ code: "invalid_argument", message: merged.message } satisfies RoomError);
      scope.localPresence = merged.next;
      if (selfMeta !== null) {
        if (upsertPeer(scope, { ...selfMeta, presence: merged.next }, merged.next)) {
          rebuildSnapshot(scope);
          schedulePeersFlush(scope);
        }
      }
      if (!isScopeConnected(scope)) {
        // Re-asserted automatically once welcome / re-join completes.
        return Promise.resolve();
      }
      const nextPatch = { ...(scope.pendingPatch ?? {}), ...cloneJson(patch) };
      scope.pendingPatch = nextPatch;
      return new Promise<void>((resolve, reject) => {
        scope.pendingResolvers.push({ resolve, reject });
        if (scope.presenceTimer === undefined) {
          const wait = Math.max(0, PRESENCE_INTERVAL_MS - (Date.now() - scope.lastSendAt));
          if (wait === 0) {
            sendPendingPresence(scope);
          } else {
            scope.presenceTimer = setTimeout(() => {
              scope.presenceTimer = undefined;
              sendPendingPresence(scope);
            }, wait);
          }
        }
      });
    };

    const peers = (): readonly FolioRoomPeer[] => scope.snapshot;

    const onPeers = (handler: (change: FolioPeersChange) => void, onError?: FolioRoomErrorCallback): FolioUnsubscribe => {
      if (typeof handler !== "function") throw new TypeError("room.onPeers handler must be a function");
      if (terminalError !== null) return scheduleImmediateError(onError, terminalError);
      if (scope.left) return scheduleImmediateError(onError, leftError());
      if (scope.error !== null) return scheduleImmediateError(onError, scope.error);
      const listener: PeerListener = {
        handler,
        onError,
        lastDelivered: new Map(),
        deliveredInitial: false,
        dead: false,
      };
      scope.peerListeners.add(listener);
      schedulePeersFlush(scope);
      return () => {
        if (listener.dead) return;
        listener.dead = true;
        scope.peerListeners.delete(listener);
      };
    };

    const connected = (): boolean => isScopeConnected(scope);

    const onConnection = (handler: (connected: boolean) => void, onError?: FolioRoomErrorCallback): FolioUnsubscribe => {
      if (typeof handler !== "function") throw new TypeError("room.onConnection handler must be a function");
      if (terminalError !== null) return scheduleImmediateError(onError, terminalError);
      if (scope.left) return scheduleImmediateError(onError, leftError());
      if (scope.error !== null) return scheduleImmediateError(onError, scope.error);
      const listener: ConnListener = { handler, onError, lastDelivered: null, dead: false };
      scope.connListeners.add(listener);
      queueMicrotask(() => {
        if (listener.dead || scope.left || scope.error !== null || terminalError !== null) return;
        if (listener.lastDelivered !== null) return;
        const current = isScopeConnected(scope);
        listener.lastDelivered = current;
        try {
          listener.handler(current);
        } catch (err) {
          reportError(err);
        }
      });
      return () => {
        if (listener.dead) return;
        listener.dead = true;
        scope.connListeners.delete(listener);
      };
    };

    return { emit, on, presence, peers, onPeers, connected, onConnection };
  }

  function makeNamedHandle(scope: Scope): FolioNamedRoom {
    const base = scopeMethods(scope);
    let leaving: Promise<void> | null = null;
    const leave = (): Promise<void> => {
      if (leaving !== null) return leaving;
      scope.left = true;
      scope.joinedOnServer = false;
      namedScopes.delete(scope.name!);
      clearScopeTimers(scope);
      const resolvers = scope.pendingResolvers;
      scope.pendingResolvers = [];
      scope.pendingPatch = null;
      for (const r of resolvers) r.resolve();
      // Stop all listeners cleanly without calling onError.
      for (const set of scope.topicListeners.values()) {
        for (const l of set) l.dead = true;
      }
      scope.topicListeners.clear();
      for (const l of scope.peerListeners) l.dead = true;
      scope.peerListeners.clear();
      for (const l of scope.connListeners) l.dead = true;
      scope.connListeners.clear();
      scope.peersById.clear();
      scope.snapshot = EMPTY_PEERS;

      leaving = wsConnected && terminalError === null
        ? call("room", "leave", [scope.name]).then(() => undefined, () => undefined)
        : Promise.resolve();
      return leaving;
    };
    return Object.freeze({ name: scope.name!, ...base, leave });
  }

  async function join(name: string): Promise<FolioNamedRoom> {
    if (terminalError !== null) throw terminalError;
    const nameErr = roomNameProblem(name);
    if (nameErr !== null) throw { code: "invalid_argument", message: nameErr } satisfies RoomError;
    const existing = namedScopes.get(name);
    if (existing) return existing.handle;
    const inFlight = pendingJoins.get(name);
    if (inFlight) return inFlight;

    const job = (async (): Promise<FolioNamedRoom> => {
      await waitConnected();
      if (terminalError !== null) throw terminalError;
      const already = namedScopes.get(name);
      if (already) return already.handle;
      let answer: { name: string; peers: PeerWire[] };
      try {
        answer = await call("room", "join", [name]) as { name: string; peers: PeerWire[] };
      } catch (rawErr) {
        const err = toRoomError(rawErr);
        if (err.code === "revoked") revokeAll(err.message);
        throw err;
      }
      if (terminalError !== null) throw terminalError;
      const scope = createScope(name);
      scope.joinedOnServer = true;
      applySnapshot(scope, Array.isArray(answer?.peers) ? answer.peers : []);
      const handle = makeNamedHandle(scope);
      namedScopes.set(name, { scope, handle });
      return handle;
    })().finally(() => {
      pendingJoins.delete(name);
    });

    pendingJoins.set(name, job);
    return job;
  }

  onPush("room", (raw) => {
    if (terminalError !== null || !raw || typeof raw !== "object") return;
    const msg = raw as PushMessage;
    switch (msg.type) {
      case "revoked":
        revokeAll(typeof msg.message === "string" ? msg.message : undefined);
        return;

      case "connection":
        if (msg.connected === false && wsConnected) {
          wsConnected = false;
          lobby.joinedOnServer = false;
          dropRemotePeers(lobby);
          notifyConnection(lobby, false);
          for (const { scope } of namedScopes.values()) {
            scope.joinedOnServer = false;
            dropRemotePeers(scope);
            notifyConnection(scope, false);
          }
        }
        return;

      case "welcome": {
        const wires = Array.isArray(msg.peers) ? msg.peers : [];
        const mine = wires.find((p) => p.sameTab || p.peer === msg.peer);
        if (mine) {
          selfMeta = { peer: mine.peer, by: mine.by, isMe: true, sameTab: true, kind: mine.kind, guest: mine.guest };
        }
        wsConnected = true;
        lobby.joinedOnServer = true;
        applySnapshot(lobby, wires);
        notifyConnection(lobby, true);
        reassertPresence(lobby);

        const waiters = [...connectedWaiters];
        connectedWaiters.clear();
        for (const w of waiters) w.resolve();

        // Re-join any active named rooms after a reconnect.
        for (const { scope } of [...namedScopes.values()]) {
          if (scope.left || scope.error !== null) continue;
          call("room", "join", [scope.name]).then(
            (res) => {
              if (terminalError !== null || scope.left || scope.error !== null) return;
              const joined = res as { peers?: PeerWire[] };
              scope.joinedOnServer = true;
              applySnapshot(scope, Array.isArray(joined?.peers) ? joined.peers : []);
              notifyConnection(scope, true);
              reassertPresence(scope);
            },
            (rawErr) => {
              if (scope.left || terminalError !== null) return;
              const err = toRoomError(rawErr);
              if (err.code === "revoked") revokeAll(err.message);
              else if (err.code === "upstream_error") return; // transient drop: next welcome retries
              else {
                namedScopes.delete(scope.name!);
                terminateScope(scope, err);
              }
            },
          );
        }
        return;
      }

      case "peer_joined":
      case "peer_updated": {
        const scope = scopeByName(msg.room);
        if (!scope || scope.left || scope.error !== null || !msg.peer) return;
        const isSelf = msg.peer.sameTab || (selfMeta !== null && msg.peer.peer === selfMeta.peer);
        if (isSelf) {
          selfMeta = { peer: msg.peer.peer, by: msg.peer.by, isMe: true, sameTab: true, kind: msg.peer.kind, guest: msg.peer.guest };
        }
        const keepLocal = isSelf && (scope.pendingPatch !== null || scope.inFlightPresence > 0);
        if (upsertPeer(scope, msg.peer, keepLocal ? scope.localPresence : undefined)) {
          rebuildSnapshot(scope);
          schedulePeersFlush(scope);
        }
        return;
      }

      case "peer_left": {
        const scope = scopeByName(msg.room);
        if (!scope || scope.left || scope.error !== null) return;
        if (scope.peersById.delete(msg.peer)) {
          rebuildSnapshot(scope);
          schedulePeersFlush(scope);
        }
        return;
      }

      case "event": {
        const scope = scopeByName(msg.room);
        if (!scope || scope.left || scope.error !== null) return;
        const set = scope.topicListeners.get(msg.topic);
        if (!set || set.size === 0) return;
        const frozen: FolioRoomMessage = Object.freeze({
          topic: msg.topic,
          ...(Object.hasOwn(msg, "data") && msg.data !== undefined ? { data: deepFreeze(cloneJson(msg.data)) } : {}),
          peer: msg.peer,
          by: msg.by ?? null,
          isMe: Boolean(msg.isMe),
          sameTab: Boolean(msg.sameTab),
          kind: msg.kind === "agent" ? "agent" : "viewer",
          guest: Boolean(msg.guest),
        });
        for (const listener of [...set]) {
          if (listener.dead) continue;
          try {
            listener.handler(frozen);
          } catch (err) {
            reportError(err);
          }
        }
        return;
      }
    }
  });

  onRevoked((err) => revokeAll(err.message));

  // Lazily trigger the shell's WebSocket now that the page asked for `use("room")`.
  void call("room", "connect", []).catch((rawErr) => {
    const err = toRoomError(rawErr);
    if (err.code === "revoked") revokeAll(err.message);
  });

  const lobbyMethods = scopeMethods(lobby);
  return {
    ...lobbyMethods,
    join,
    canSendToClaudeSession: () => Promise.resolve("off"),
    sendToClaudeSession: () => Promise.reject(CLAUDE_UNAVAILABLE),
  };
}
