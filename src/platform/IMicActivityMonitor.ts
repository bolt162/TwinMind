/**
 * IMicActivityMonitor — fires when *any* process opens the mic.
 *
 * Architecture: §8.1 — primitive for the meeting-auto-detect UX. macOS impl
 * wraps `kAudioDevicePropertyDeviceIsRunningSomewhere`; Windows impl will
 * wrap `IAudioSessionManager2`.
 *
 * No TCC prompt required (it's a device-state read, not a content read).
 */

/** Best-effort identity of the process currently capturing the mic. */
export interface MicCaptureSource {
  readonly pid: number | null;
  /** App bundle id, e.g. 'us.zoom.xos' / 'com.google.Chrome'. */
  readonly bundleId: string | null;
  /** Friendly display name, e.g. 'zoom.us' / 'Google Chrome'. */
  readonly name: string | null;
}

export interface IMicActivityMonitor {
  start(): void;
  stop(): void;
  /** Fired when another process opens the default-input mic. */
  onMicStarted(cb: () => void): () => void;
  /** Fired when the same process releases the default-input mic. */
  onMicStopped(cb: () => void): () => void;
  /**
   * Best-effort: which process is currently capturing the default-input mic.
   * Returns null when it can't be resolved (older macOS, audio-capture not
   * granted, nobody capturing). Optional — platforms / test fakes may omit it,
   * in which case callers treat the source as unknown.
   */
  currentSource?(): MicCaptureSource | null;

  /**
   * Best-effort: EVERY process currently capturing the default-input mic.
   * Returns `null` when the source list can't be determined (older macOS,
   * audio-capture not granted, query failed) — distinct from `[]`, which means
   * "supported, nobody capturing". The meeting auto-stop watcher needs the full
   * list (not just `currentSource`'s single best) so it can tell whether a
   * SPECIFIC detected app is still capturing even while TwinMind itself holds
   * the mic. Optional — platforms / test fakes may omit it, in which case
   * auto-stop is disabled (callers treat a missing impl as "can't determine").
   */
  listCaptureSources?(): MicCaptureSource[] | null;
}
