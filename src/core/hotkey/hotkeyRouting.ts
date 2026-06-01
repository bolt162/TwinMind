/**
 * hotkeyRouting — pure decision helpers for the two-hotkey setup (dictation +
 * meeting). Kept Electron-free so the routing/collision rules are exhaustively
 * unit-testable; main.ts wires the side effects (registration, Globe routing,
 * Fn-usage suppression) around these.
 *
 * The two asymmetries these helpers encode:
 *   - Dictation's `null` is the built-in default meaning "use the Globe (Fn)
 *     key". The meeting hotkey has no such null — it's always a concrete combo.
 *   - At most ONE mode can own Fn (the collision rule forbids both). When
 *     dictation owns Fn, meeting can't; dictation-first resolution is therefore
 *     unambiguous.
 */

import { FN_ONLY_HOTKEY, hotkeysEqual, type Hotkey } from './HotkeyTypes';

/** True iff `h` is the Fn (Globe) key alone — the one binding uiohook can't see. */
export function isFnOnlyHotkey(h: Hotkey): boolean {
  return h.modifiers.length === 1 && h.modifiers[0] === 'Fn' && h.key === null;
}

/**
 * Dictation's effective hotkey. `null` (the built-in default) resolves to the
 * explicit Fn-only form so it can be compared against the meeting hotkey.
 */
export function effectiveDictationHotkey(primary: Hotkey | null): Hotkey {
  return primary ?? FN_ONLY_HOTKEY;
}

/**
 * Which mode (if any) the Globe (Fn) key currently drives:
 *   - 'dictation' when dictation's hotkey is null/Fn-only,
 *   - else 'meeting' when the meeting hotkey is Fn-only,
 *   - else null (neither uses Fn → the Globe key is suppressed).
 */
export function resolveFnAssignment(
  primary: Hotkey | null,
  meeting: Hotkey | null,
): 'dictation' | 'meeting' | null {
  if (primary === null || isFnOnlyHotkey(primary)) return 'dictation';
  if (meeting !== null && isFnOnlyHotkey(meeting)) return 'meeting';
  return null;
}

/**
 * True iff the meeting hotkey would collide with dictation (same combo, with
 * dictation's `null` normalized to Fn). Used both by the capture UI to reject a
 * duplicate and by main as a registration backstop.
 */
export function meetingCollidesWithDictation(
  meeting: Hotkey | null,
  primary: Hotkey | null,
): boolean {
  if (meeting === null) return false;
  return hotkeysEqual(meeting, effectiveDictationHotkey(primary));
}
