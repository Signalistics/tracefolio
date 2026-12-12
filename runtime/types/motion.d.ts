// The `motion` namespace (runtime/src/caps/motion.ts; the viewer shell owns `devicemotion` and
// `deviceorientation` listeners). Available when the artifact declares `motion` on both the viewed
// and current versions (person viewers only; excluded on exported copies).

interface FolioMotionTriplet {
  x: number | null;
  y: number | null;
  z: number | null;
}

interface FolioMotionRotationRate {
  alpha: number | null;
  beta: number | null;
  gamma: number | null;
}

interface FolioMotionOrientation {
  alpha: number | null;
  beta: number | null;
  gamma: number | null;
  absolute: boolean;
}

interface FolioMotionReading {
  acceleration: FolioMotionTriplet;
  accelerationIncludingGravity: FolioMotionTriplet;
  rotationRate: FolioMotionRotationRate;
  orientation: FolioMotionOrientation;
  interval: number | null;
  timestamp: number;
}

interface FolioMotionWatchOptions {
  /** Maximum update frequency in Hz (1..60, default 20). */
  rateHz?: number;
  /** Optional callback invoked if the motion watch is revoked or fails. */
  onError?: (error: FolioCallError) => void;
  /** Optional AbortSignal to stop watching. */
  signal?: AbortSignal;
}

interface FolioMotion {
  /** Watch throttled device motion and orientation readings until stopped. */
  watch(cb: (reading: FolioMotionReading) => void, options?: FolioMotionWatchOptions): Promise<FolioSensorWatch>;
  /** Stop any active motion watch immediately. */
  stop(): void;
}
