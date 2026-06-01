import { describe, it, expect } from 'vitest';
import {
  effectiveDictationHotkey,
  isFnOnlyHotkey,
  meetingCollidesWithDictation,
  resolveFnAssignment,
} from '@core/hotkey/hotkeyRouting';
import { FN_ONLY_HOTKEY, type Hotkey } from '@core/hotkey/HotkeyTypes';

const RIGHT_OPT: Hotkey = { modifiers: ['AltRight'], key: null };
const LEFT_OPT: Hotkey = { modifiers: ['AltLeft'], key: null };
const CMD_SHIFT_D: Hotkey = {
  modifiers: ['MetaLeft', 'ShiftLeft'],
  key: { code: 'KeyD', display: 'D' },
};

describe('isFnOnlyHotkey', () => {
  it('is true only for Fn alone', () => {
    expect(isFnOnlyHotkey(FN_ONLY_HOTKEY)).toBe(true);
    expect(isFnOnlyHotkey(RIGHT_OPT)).toBe(false);
    expect(isFnOnlyHotkey({ modifiers: ['Fn', 'ShiftLeft'], key: null })).toBe(false);
    expect(isFnOnlyHotkey({ modifiers: ['Fn'], key: { code: 'KeyA', display: 'A' } })).toBe(false);
  });
});

describe('effectiveDictationHotkey', () => {
  it('normalizes null (the default) to the Fn-only hotkey', () => {
    expect(effectiveDictationHotkey(null)).toEqual(FN_ONLY_HOTKEY);
    expect(effectiveDictationHotkey(CMD_SHIFT_D)).toBe(CMD_SHIFT_D);
  });
});

describe('resolveFnAssignment', () => {
  it('gives Fn to dictation when dictation is null (default)', () => {
    expect(resolveFnAssignment(null, RIGHT_OPT)).toBe('dictation');
  });

  it('gives Fn to dictation when dictation is explicitly Fn-only', () => {
    expect(resolveFnAssignment(FN_ONLY_HOTKEY, RIGHT_OPT)).toBe('dictation');
  });

  it('gives Fn to meeting when dictation is non-Fn and meeting is Fn-only', () => {
    expect(resolveFnAssignment(CMD_SHIFT_D, FN_ONLY_HOTKEY)).toBe('meeting');
  });

  it('returns null when neither mode uses Fn', () => {
    expect(resolveFnAssignment(CMD_SHIFT_D, RIGHT_OPT)).toBeNull();
  });

  it('prefers dictation when (illegally) both are Fn — collision rules prevent this state', () => {
    expect(resolveFnAssignment(FN_ONLY_HOTKEY, FN_ONLY_HOTKEY)).toBe('dictation');
  });
});

describe('meetingCollidesWithDictation', () => {
  it('detects an identical concrete combo', () => {
    expect(meetingCollidesWithDictation(LEFT_OPT, LEFT_OPT)).toBe(true);
    expect(meetingCollidesWithDictation(CMD_SHIFT_D, { ...CMD_SHIFT_D })).toBe(true);
  });

  it('detects meeting=Fn colliding with the default (null) dictation', () => {
    // The Fn-move trap: dictation is still on Fn (null) and the user tries to
    // give Fn to meeting — must be rejected via the null→Fn normalization.
    expect(meetingCollidesWithDictation(FN_ONLY_HOTKEY, null)).toBe(true);
    expect(meetingCollidesWithDictation(FN_ONLY_HOTKEY, FN_ONLY_HOTKEY)).toBe(true);
  });

  it('allows distinct combos, including Fn-for-meeting once dictation is non-Fn', () => {
    expect(meetingCollidesWithDictation(RIGHT_OPT, CMD_SHIFT_D)).toBe(false);
    expect(meetingCollidesWithDictation(FN_ONLY_HOTKEY, CMD_SHIFT_D)).toBe(false);
    // Default pairing (dictation=Fn, meeting=Right Option) never collides.
    expect(meetingCollidesWithDictation(RIGHT_OPT, null)).toBe(false);
  });
});
