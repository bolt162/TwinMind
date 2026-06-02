/**
 * DarwinMicActivityMonitor — wraps the native addon's `micMonitor` export.
 *
 * Architecture: §8.1 — `kAudioDevicePropertyDeviceIsRunningSomewhere` on the
 * default input device. The addon's index.js exposes `started` / `stopped`
 * events; this adapter forwards them through the platform interface.
 *
 * Loading the addon throws (per the addon's index.js) if its native binary
 * isn't built. Composition should wrap construction in a try/catch so the
 * app falls back to no meeting auto-detect rather than failing to start.
 */

import type { IMicActivityMonitor, MicCaptureSource } from '../IMicActivityMonitor';

interface NativeMicMonitor {
  start(): void;
  stop(): void;
  on(event: 'started' | 'stopped', cb: () => void): () => void;
}

interface NativeAddon {
  micMonitor: () => NativeMicMonitor;
  inputCaptureSource?: () => MicCaptureSource | null;
  inputCaptureSources?: () => MicCaptureSource[] | null;
}

export class DarwinMicActivityMonitor implements IMicActivityMonitor {
  private readonly inner: NativeMicMonitor;
  private readonly native: NativeAddon;

  /** Construct over the addon's `micMonitor()` factory. */
  constructor() {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    this.native = require('@twinmind/coreaudio-darwin') as NativeAddon;
    this.inner = this.native.micMonitor();
  }

  start(): void {
    this.inner.start();
  }

  stop(): void {
    this.inner.stop();
  }

  onMicStarted(cb: () => void): () => void {
    return this.inner.on('started', cb);
  }

  onMicStopped(cb: () => void): () => void {
    return this.inner.on('stopped', cb);
  }

  /** Which process is currently capturing the mic; null if unresolved. */
  currentSource(): MicCaptureSource | null {
    if (typeof this.native.inputCaptureSource !== 'function') return null;
    try {
      return this.native.inputCaptureSource();
    } catch {
      return null;
    }
  }

  /**
   * Every process currently capturing the mic; `null` if the list can't be
   * determined (older macOS, not granted, query failed), `[]` if nobody is
   * capturing. Forwards to the addon's `inputCaptureSources`, which already
   * normalizes the shape and preserves the null-vs-`[]` distinction.
   */
  listCaptureSources(): MicCaptureSource[] | null {
    if (typeof this.native.inputCaptureSources !== 'function') return null;
    try {
      return this.native.inputCaptureSources();
    } catch {
      return null;
    }
  }
}
