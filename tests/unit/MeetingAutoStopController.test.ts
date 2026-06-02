import { describe, it, expect, vi } from 'vitest';
import { FakeClock } from '@core/util/Clock';
import { MeetingAutoStopController } from '@core/meeting/MeetingAutoStopController';
import type { MicCaptureSource } from '@platform/IMicActivityMonitor';

const ZOOM: MicCaptureSource = { pid: 4242, bundleId: 'us.zoom.xos', name: 'zoom.us' };
const MUSIC: MicCaptureSource = { pid: 99, bundleId: 'com.apple.Music', name: 'Music' };
const GRACE = 9_000;
const CONFIRM = 20_000;

/** Build a controller whose capture list and ended-callback are test-driven.
 *  `pollIntervalMs: 0` → no real timer; the test calls `tick()` itself. */
function makeController(initial: MicCaptureSource[] | null = []) {
  const clock = new FakeClock(1_000);
  let sources: MicCaptureSource[] | null = initial;
  const setSources = (s: MicCaptureSource[] | null) => {
    sources = s;
  };
  const onMeetingEnded = vi.fn<(sessionId: string) => void>();
  const controller = new MeetingAutoStopController({
    listCaptureSources: () => sources,
    onMeetingEnded,
    clock,
    pollIntervalMs: 0,
    absenceGraceMs: GRACE,
    confirmWindowMs: CONFIRM,
  });
  return { controller, clock, setSources, onMeetingEnded };
}

const target = { sessionId: 'sess-1', bundleId: 'us.zoom.xos', pid: 4242 };

describe('MeetingAutoStopController', () => {
  it('stops the meeting after the detected app is absent for the grace window', () => {
    const { controller, clock, setSources, onMeetingEnded } = makeController([ZOOM]);
    controller.arm(target);

    controller.tick(); // confirm present
    expect(onMeetingEnded).not.toHaveBeenCalled();

    // Zoom leaves the call.
    setSources([]);
    clock.advance(3_000);
    controller.tick(); // absence starts; below grace
    expect(onMeetingEnded).not.toHaveBeenCalled();

    clock.advance(GRACE); // now past the grace window
    controller.tick();
    expect(onMeetingEnded).toHaveBeenCalledOnce();
    expect(onMeetingEnded).toHaveBeenCalledWith('sess-1');
  });

  it('never stops on absent-from-the-start (present-confirmation guard)', () => {
    const { controller, clock, setSources, onMeetingEnded } = makeController([]);
    controller.arm(target);

    // The source is never seen; keep ticking well past the grace window but
    // below the confirm window.
    setSources([]);
    for (let i = 0; i < 3; i++) {
      clock.advance(GRACE);
      controller.tick();
    }
    expect(onMeetingEnded).not.toHaveBeenCalled();
  });

  it('disarms after the confirm window if the source is never observed present', () => {
    const { controller, clock, setSources, onMeetingEnded } = makeController([]);
    controller.arm(target);

    clock.advance(CONFIRM + 1);
    controller.tick(); // gives up

    // Even if the source now appears and later leaves, no stop fires (disarmed).
    setSources([ZOOM]);
    controller.tick();
    setSources([]);
    clock.advance(GRACE * 2);
    controller.tick();
    expect(onMeetingEnded).not.toHaveBeenCalled();
  });

  it('does not stop while the detected app is still capturing', () => {
    const { controller, clock, setSources, onMeetingEnded } = makeController([ZOOM]);
    controller.arm(target);
    controller.tick();

    // Zoom keeps the mic the whole time.
    for (let i = 0; i < 5; i++) {
      clock.advance(GRACE);
      controller.tick();
      setSources([ZOOM]);
    }
    expect(onMeetingEnded).not.toHaveBeenCalled();
  });

  it('ignores unrelated streams stopping (multi-stream edge case)', () => {
    const { controller, clock, setSources, onMeetingEnded } = makeController([ZOOM, MUSIC]);
    controller.arm(target);
    controller.tick(); // confirm Zoom present

    // Music stops, Zoom continues — must NOT trigger a stop.
    setSources([ZOOM]);
    clock.advance(GRACE * 2);
    controller.tick();
    expect(onMeetingEnded).not.toHaveBeenCalled();
  });

  it('treats a brief blip shorter than the grace window as continuing', () => {
    const { controller, clock, setSources, onMeetingEnded } = makeController([ZOOM]);
    controller.arm(target);
    controller.tick();

    // Drop out briefly (route switch), then come back before the grace elapses.
    setSources([]);
    clock.advance(GRACE - 1_000);
    controller.tick();
    setSources([ZOOM]);
    clock.advance(1_000);
    controller.tick(); // absence clock reset by re-appearance
    expect(onMeetingEnded).not.toHaveBeenCalled();

    // A later sustained absence still stops it: one tick registers the absence,
    // a later tick past the grace fires.
    setSources([]);
    controller.tick();
    clock.advance(GRACE);
    controller.tick();
    expect(onMeetingEnded).toHaveBeenCalledOnce();
  });

  it('does not arm when the capture list is unavailable (null)', () => {
    const { controller, clock, setSources, onMeetingEnded } = makeController(null);
    controller.arm(target); // arm() probes once, sees null → no-op

    setSources([]); // even if it later "works", nothing was armed
    clock.advance(CONFIRM + GRACE);
    controller.tick();
    expect(onMeetingEnded).not.toHaveBeenCalled();
  });

  it('does not arm without a bundle id', () => {
    const { controller, clock, setSources, onMeetingEnded } = makeController([ZOOM]);
    controller.arm({ sessionId: 'sess-x', bundleId: '', pid: null });

    setSources([]);
    clock.advance(CONFIRM + GRACE);
    controller.tick();
    expect(onMeetingEnded).not.toHaveBeenCalled();
  });

  it('ignores a transient null reading without advancing the absence clock', () => {
    const { controller, clock, setSources, onMeetingEnded } = makeController([ZOOM]);
    controller.arm(target);
    controller.tick(); // confirmed present

    setSources([]);
    clock.advance(5_000);
    controller.tick(); // absence started at t+5s

    // A null reading mid-absence must NOT count as "absent" or as "present".
    setSources(null);
    clock.advance(GRACE);
    controller.tick(); // no information — absence clock unchanged
    expect(onMeetingEnded).not.toHaveBeenCalled();

    // Once readings resume and the source is still gone past grace, it stops.
    setSources([]);
    clock.advance(GRACE);
    controller.tick();
    expect(onMeetingEnded).toHaveBeenCalledOnce();
  });

  it('matches by pid when the bundle id is missing on the source', () => {
    const pidOnly: MicCaptureSource = { pid: 4242, bundleId: null, name: null };
    const { controller, clock, setSources, onMeetingEnded } = makeController([pidOnly]);
    controller.arm(target); // target.pid === 4242
    controller.tick(); // confirm present via pid

    setSources([]);
    controller.tick(); // register absence
    clock.advance(GRACE + 1);
    controller.tick(); // fire
    expect(onMeetingEnded).toHaveBeenCalledOnce();
  });

  it('pauses on sessionId=null and resumes (re-confirming) on the same session', () => {
    const { controller, clock, setSources, onMeetingEnded } = makeController([ZOOM]);
    controller.arm(target);
    controller.tick(); // confirmed present

    // Sleep pause: session goes null → polling paused. Ticks are no-ops.
    controller.notifyActiveSession(null);
    setSources([]);
    clock.advance(GRACE * 3);
    controller.tick();
    expect(onMeetingEnded).not.toHaveBeenCalled();

    // Resume same session: must re-confirm presence before it can stop again.
    controller.notifyActiveSession('sess-1');
    setSources([]); // absent right after resume → must NOT stop (not re-confirmed)
    clock.advance(GRACE * 2);
    controller.tick();
    expect(onMeetingEnded).not.toHaveBeenCalled();

    // Zoom is back (re-confirm), then leaves for good → stop.
    setSources([ZOOM]);
    controller.tick();
    setSources([]);
    controller.tick(); // register absence
    clock.advance(GRACE + 1);
    controller.tick(); // fire
    expect(onMeetingEnded).toHaveBeenCalledOnce();
  });

  it('clears the target when a different session takes over', () => {
    const { controller, clock, setSources, onMeetingEnded } = makeController([ZOOM]);
    controller.arm(target);
    controller.tick();

    controller.notifyActiveSession('other-session'); // different recording
    setSources([]);
    clock.advance(GRACE * 2);
    controller.tick();
    expect(onMeetingEnded).not.toHaveBeenCalled();
  });

  it('dispose() prevents any further stop', () => {
    const { controller, clock, setSources, onMeetingEnded } = makeController([ZOOM]);
    controller.arm(target);
    controller.tick();

    controller.dispose();
    setSources([]);
    clock.advance(GRACE * 2);
    controller.tick();
    expect(onMeetingEnded).not.toHaveBeenCalled();
  });

  it('fires onMeetingEnded at most once per armed meeting', () => {
    const { controller, clock, setSources, onMeetingEnded } = makeController([ZOOM]);
    controller.arm(target);
    controller.tick();

    setSources([]);
    clock.advance(GRACE + 1);
    controller.tick(); // stop fires; target cleared
    clock.advance(GRACE + 1);
    controller.tick(); // no target anymore
    expect(onMeetingEnded).toHaveBeenCalledOnce();
  });
});
