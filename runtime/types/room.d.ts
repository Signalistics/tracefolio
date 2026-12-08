// Folio's `room` capability: ephemeral real-time presence, broadcasts, and named sub-rooms per artifact.

type FolioRoomErrorCode =
  | "invalid_argument"
  | "not_permitted"
  | "limit_reached"
  | "upstream_error"
  | "claude_unavailable"
  | "rate_limited"
  | "revoked"
  | "not_granted"
  | "capability_disabled"
  | "capability_removed"
  | "transform_error";

type FolioRoomErrorCallback = (error: { code: FolioRoomErrorCode; message: string }) => void;

interface FolioRoomSender {
  readonly peer: string;
  readonly by: string | null;
  readonly isMe: boolean;
  readonly sameTab: boolean;
  readonly kind: "viewer" | "agent";
  readonly guest: boolean;
}

interface FolioRoomMessage extends FolioRoomSender {
  readonly topic: string;
  readonly data?: unknown;
}

interface FolioRoomPeer extends FolioRoomSender {
  readonly presence: Readonly<Record<string, unknown>>;
  readonly updatedAt: number;
}

interface FolioPeersChange {
  readonly peers: readonly FolioRoomPeer[];
  readonly joined: readonly FolioRoomPeer[];
  readonly left: readonly FolioRoomPeer[];
  readonly updated: readonly FolioRoomPeer[];
}

interface FolioNamedRoom {
  readonly name: string;
  emit(topic: string, data?: unknown): Promise<void>;
  on(topic: string, handler: (msg: FolioRoomMessage) => void, onError?: FolioRoomErrorCallback): FolioUnsubscribe;
  presence(patch: Record<string, unknown>): Promise<void>;
  peers(): readonly FolioRoomPeer[];
  onPeers(handler: (change: FolioPeersChange) => void, onError?: FolioRoomErrorCallback): FolioUnsubscribe;
  connected(): boolean;
  onConnection(handler: (connected: boolean) => void, onError?: FolioRoomErrorCallback): FolioUnsubscribe;
  leave(): Promise<void>;
}

type FolioCanSendToClaudeSession = "available" | "available_if_summoned" | "available_if_opened" | "no_session" | "unsupported" | "off";

interface FolioRoom {
  emit(topic: string, data?: unknown): Promise<void>;
  on(topic: string, handler: (msg: FolioRoomMessage) => void, onError?: FolioRoomErrorCallback): FolioUnsubscribe;
  presence(patch: Record<string, unknown>): Promise<void>;
  peers(): readonly FolioRoomPeer[];
  onPeers(handler: (change: FolioPeersChange) => void, onError?: FolioRoomErrorCallback): FolioUnsubscribe;
  join(name: string): Promise<FolioNamedRoom>;
  connected(): boolean;
  onConnection(handler: (connected: boolean) => void, onError?: FolioRoomErrorCallback): FolioUnsubscribe;
  canSendToClaudeSession(): Promise<FolioCanSendToClaudeSession>;
  sendToClaudeSession(data: Record<string, unknown>, options?: Record<string, unknown>): Promise<{ to: string; id?: string }>;
}
