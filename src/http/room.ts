// HTTP / WebSocket adapter for the `room` capability: delegates Bun WebSocket lifecycle events
// directly to the server's in-memory RoomHub, with a 16 KiB frame cap and 120 s idle timeout.
import type { WebSocketHandler } from "bun";
import type { RoomHub, RoomPeerMeta } from "../domain/room/hub";

const MAX_FRAME_BYTES = 16 * 1024;
const IDLE_TIMEOUT_SECONDS = 120;

export function roomWebSocket(hub: RoomHub): WebSocketHandler<RoomPeerMeta> {
  return {
    maxPayloadLength: MAX_FRAME_BYTES,
    idleTimeout: IDLE_TIMEOUT_SECONDS,
    open(ws) {
      hub.open(ws, ws.data);
    },
    message(ws, msg) {
      hub.message(ws, msg);
    },
    close(ws) {
      hub.close(ws);
    },
  };
}
