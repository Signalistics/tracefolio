// The `screen` namespace (runtime/types/screen.d.ts).
import type { Bridge } from "../bridge";
import { createVideoSensor } from "./video-sensor";

const CAPTURE_KEYS = ["maxWidth", "maxHeight", "format", "quality"] as const;
const STREAM_KEYS = [...CAPTURE_KEYS, "fps", "maxDurationMs"] as const;

export function screen(bridge: Bridge): FolioScreen {
  const { single, stream, stop } = createVideoSensor<
    FolioScreenFrame,
    FolioScreenCaptureOptions,
    FolioScreenStreamOptions,
    FolioScreenStream
  >(bridge, "screen", "capture", CAPTURE_KEYS, STREAM_KEYS);
  return { capture: single, stream, stop };
}
