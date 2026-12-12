// The `camera` namespace (runtime/types/camera.d.ts).
import type { Bridge } from "../bridge";
import { createVideoSensor } from "./video-sensor";

const PHOTO_KEYS = ["facingMode", "maxWidth", "maxHeight", "format", "quality"] as const;
const STREAM_KEYS = [...PHOTO_KEYS, "fps", "maxDurationMs"] as const;

export function camera(bridge: Bridge): FolioCamera {
  const { single, stream, stop } = createVideoSensor<
    FolioCameraFrame,
    FolioCameraPhotoOptions,
    FolioCameraStreamOptions,
    FolioCameraStream
  >(bridge, "camera", "photo", PHOTO_KEYS, STREAM_KEYS);
  return { photo: single, stream, stop };
}
