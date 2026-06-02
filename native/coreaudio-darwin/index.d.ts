/**
 * @twinmind/coreaudio-darwin — type declarations.
 *
 * The .d.ts mirrors the JS adapter in `index.js`. The native .node binary is
 * not typed directly; this surface is what audio-process consumes.
 */

export interface ICaptureLike {
  start(opts?: unknown): Promise<void>;
  stop(): Promise<void>;
  /** Mid-session device hot-swap; empty string = follow system default. */
  setDevice(deviceId: string): void;
  on(event: 'pcm', cb: (buf: Buffer, capturedAtMonoNs: bigint) => void): () => void;
  on(event: 'deviceChange', cb: (info: { label: string | null }) => void): () => void;
  on(event: 'rebound', cb: () => void): () => void;
  on(event: 'error', cb: (err: Error) => void): () => void;
}

export interface IMicMonitorLike {
  start(): void;
  stop(): void;
  on(event: 'started', cb: () => void): () => void;
  on(event: 'stopped', cb: () => void): () => void;
}

export interface IDeviceChangeMonitorLike {
  start(): void;
  stop(): void;
  on(
    event: 'change',
    cb: (info: {
      label: string | null;
      kind: 'built_in' | 'bluetooth' | 'usb' | 'other';
      noDevice: boolean;
    }) => void,
  ): () => void;
}

export interface InputDeviceInfo {
  /** Stable CoreAudio device UID — pass as `CaptureStartOptions.deviceId`. */
  readonly id: string;
  /** Human-readable name ("MacBook Pro Microphone", "AirPods Pro"). */
  readonly name: string;
  /** True iff this device is currently the system default input. */
  readonly isDefault: boolean;
  /** Transport class read from kAudioDevicePropertyTransportType — used by
   *  the Settings picker to group entries. "other" covers aggregate, virtual,
   *  HDMI, and unknown transports. */
  readonly kind: 'built_in' | 'bluetooth' | 'usb' | 'other';
}

export interface IGlobeKeyLike {
  /** Install the CGEventTap. Returns true on success, false if macOS
   *  Accessibility permission is missing. Idempotent while already running. */
  start(): boolean;
  stop(): void;
  on(event: 'press', cb: () => void): () => void;
  on(event: 'release', cb: () => void): () => void;
  /**
   * Fires when the native event-tap callback has determined the CGEventTap
   * is dead and torn it down. Two causes today:
   *   - macOS revoked Accessibility (kCGEventTapDisabledByUserInput).
   *   - Timeout-re-enable storm or trust missing on re-enable.
   * The manager should mark the tap uninstalled and poll trust before
   * calling start() again.
   */
  on(event: 'tap_lost', cb: () => void): () => void;
}

export declare function micCapture(): ICaptureLike;
export declare function micMonitor(): IMicMonitorLike;
export declare function deviceMonitor(): IDeviceChangeMonitorLike;
export declare function listInputDevices(): InputDeviceInfo[];
export declare function globeKey(): IGlobeKeyLike;

/**
 * Synthesize a Cmd+V keystroke. Returns true if the events were posted
 * (caller should still gate on Accessibility being trusted, since CGEventPost
 * silently drops events for untrusted processes).
 */
export declare function pasteCommandV(): boolean;

export interface IFnUsageTypeLike {
  /**
   * Read NSGlobalDomain.AppleFnUsageType. Returns:
   *   0 = Do Nothing
   *   1 = Show Emoji & Symbols (macOS default)
   *   2 = Change Input Source
   *   3 = Start Dictation
   *   null = key unset (OS treats as 1) or addon missing
   */
  get(): number | null;
  /** Persist and live-reload the value. Returns true on success. */
  set(value: number): boolean;
}
export declare function fnUsageType(): IFnUsageTypeLike;

/**
 * macOS TCC state for kTCCServiceAudioCapture (NSAudioCaptureUsageDescription).
 * Synchronous database lookup; safe to call from any thread, including while
 * audiotee is recording. 'unavailable' means the private TCC symbol couldn't
 * be resolved on this macOS version — treat as 'not_determined' for UI.
 */
export type AudioCaptureGrant = 'authorized' | 'denied' | 'not_determined' | 'unavailable';
export declare function audioCapturePreflight(): AudioCaptureGrant;

/**
 * Trigger the OS prompt for audio-capture if state is not_determined; resolve
 * with the current grant otherwise. Never throws. Resolves with one of
 * 'authorized' | 'denied' | 'unavailable'.
 */
export declare function audioCaptureRequest(): Promise<'authorized' | 'denied' | 'unavailable'>;

/**
 * The process currently capturing the default-input microphone, or null.
 * macOS 14.2+ Core Audio process objects; resolves a friendly name via
 * NSRunningApplication. Native apps resolve exactly; a browser meeting
 * resolves to the browser. null when unavailable / not granted / nobody
 * capturing. Synchronous, side-effect-free, never throws.
 */
export interface InputCaptureSource {
  readonly pid: number | null;
  readonly bundleId: string | null;
  readonly name: string | null;
}
export declare function inputCaptureSource(): InputCaptureSource | null;

/**
 * Every process currently capturing the default-input mic (macOS 14.2+ Core
 * Audio process objects). Returns an array of sources, or `null` when the API
 * is unavailable / the query failed / audio-capture isn't granted. The
 * distinction matters to callers: `[]` = "API works, nobody capturing";
 * `null` = "can't determine". Synchronous, side-effect-free, never throws.
 *
 * Used by the meeting auto-stop watcher to detect when the SPECIFIC detected
 * meeting app releases the mic — the device-level "running somewhere" flag
 * can't tell, since TwinMind's own capture keeps it `true`.
 */
export declare function inputCaptureSources(): InputCaptureSource[] | null;
