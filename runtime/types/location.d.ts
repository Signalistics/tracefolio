// The `location` namespace (runtime/src/caps/location.ts; the viewer shell owns `navigator.geolocation`).
// Available when the artifact declares `location` on both the viewed and current versions (person
// viewers only; excluded on exported copies).

interface FolioLocationReading {
  latitude: number;
  longitude: number;
  accuracy: number;
  altitude: number | null;
  altitudeAccuracy: number | null;
  heading: number | null;
  speed: number | null;
  timestamp: number;
}

interface FolioLocationOptions {
  /** Request high-accuracy positioning (default false). */
  highAccuracy?: boolean;
  /** Position timeout in milliseconds (1,000..60,000, default 15,000). */
  timeoutMs?: number;
  /** Maximum cached position age in milliseconds (0..300,000, default 0). */
  maximumAgeMs?: number;
  /** Optional AbortSignal to cancel the request or stop watching. */
  signal?: AbortSignal;
}

interface FolioLocationWatchOptions extends FolioLocationOptions {
  /** Optional callback invoked if the geolocation watch reports an error or is revoked. */
  onError?: (error: FolioCallError) => void;
}

interface FolioSensorWatch {
  /** Whether this sensor watch is currently active. */
  readonly active: boolean;
  /** Stops watching immediately and releases the sensor. */
  stop(): void;
}

interface FolioLocation {
  /** Read the viewer's current geographic position once. */
  current(options?: FolioLocationOptions): Promise<FolioLocationReading>;
  /** Watch the viewer's geographic position continuously until stopped. */
  watch(cb: (reading: FolioLocationReading) => void, options?: FolioLocationWatchOptions): Promise<FolioSensorWatch>;
  /** Stop any active location watch or pending location read immediately. */
  stop(): void;
}
