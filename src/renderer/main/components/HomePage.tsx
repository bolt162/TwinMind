/**
 * HomePage — the default landing tab (Figma light design).
 *
 * Orients the user with two recording entry points:
 *   - Dictation: the configurable hotkey (hold-to-talk + double-tap-for-
 *     hands-free), rendered as live hotkey pills.
 *   - Meeting: the HUD's "Capture Notes" button.
 *
 * Plus a focusable "Try it" scratch field the user can dictate into (the OS
 * paste service drops transcribed text into whatever has cursor focus at
 * release time). The greeting is static per the design ("Get started with
 * TwinMind"); the shell (nav, View-all-memories, Ask-me-anything) lives in
 * Layout.
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { formatHotkey, type Hotkey } from '@core/hotkey/HotkeyTypes';
import { Pill } from '@/components/ui/pill';
import { Textarea } from '@/components/ui/textarea';
import { track } from '@/lib/analytics';
import sparkleUrl from '@/assets/home/sparkle.svg';

export function HomePage() {
  const hotkeyLabel = useHotkeyLabel();

  // One view event per mount — the key "Home opened" signal.
  useEffect(() => {
    track('home_viewed');
  }, []);

  return (
    <section className="mx-auto flex h-full max-w-2xl flex-col gap-4 pb-2">
      <h1 className="text-2xl font-semibold tracking-tight text-primary">
        Get started with TwinMind
      </h1>

      <Section title="Dictation mode">
        <InstructionRow>
          <span>Press and hold</span>
          <Pill data-testid="home-hotkey-label">{hotkeyLabel}</Pill>
          <span>speak then release to insert</span>
        </InstructionRow>
        <InstructionRow>
          <span>Double-tap</span>
          <Pill>{hotkeyLabel}</Pill>
          <span>to start hands free dictation, single-tap to stop</span>
        </InstructionRow>
      </Section>

      <TryItField />

      <Section title="Meeting mode">
        <InstructionRow>
          <span>Hover the floating microphone, then click the</span>
          <Pill>Capture Notes</Pill>
          <span>button to start; click it again to stop.</span>
        </InstructionRow>
      </Section>
    </section>
  );
}

/** A heading + its instruction rows. */
function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-3 py-2">
      <h2 className="text-base font-semibold text-primary">{title}</h2>
      <div className="flex flex-col gap-2">{children}</div>
    </div>
  );
}

/**
 * One instruction line: the sparkle accent + flowing text/pills. Children are
 * text `<span>`s and `<Pill>`s laid out inline; the row wraps gracefully when
 * the window is narrow.
 */
function InstructionRow({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-start gap-1.5">
      <img src={sparkleUrl} alt="" aria-hidden className="mt-0.5 size-[22px] shrink-0" />
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm font-medium text-foreground">
        {children}
      </div>
    </div>
  );
}

/**
 * Frosted scratch field the user can focus to test dictation-paste. The OS
 * paste service drops transcribed text into whatever has cursor focus at
 * release time, so clicking inside this field then dictating lands the result
 * here. No save/persist — pure scratch space.
 */
function TryItField() {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const [value, setValue] = useState('');

  return (
    <Textarea
      ref={ref}
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onFocus={() => track('try_it_field_focused')}
      placeholder="Try it here. Press & hold the hotkey and speak"
      data-testid="home-try-it-field"
      className="h-[100px] resize-none rounded-2xl border-white/70 bg-white/90 p-3 text-sm shadow-sm backdrop-blur-xl placeholder:text-muted-foreground"
    />
  );
}

/**
 * Live-refreshing hotkey label. Subscribes to HOTKEY_CHANGED so the steps
 * reflect a fresh capture without a reload. Falls back to "🌐 Fn" when
 * nothing's configured — Globe is the always-on default.
 */
function useHotkeyLabel(): string {
  const [label, setLabel] = useState<string>('🌐 Fn');
  useEffect(() => {
    const apply = (primary: Hotkey | null) => {
      setLabel(primary ? formatHotkey(primary) : '🌐 Fn');
    };
    void window.electronAPI.settings
      .get()
      .then((s) => {
        const primary = (s as { hotkeys?: { primary?: Hotkey | null } }).hotkeys?.primary;
        apply(primary ?? null);
      })
      .catch(() => {});
    const unsub = window.electronAPI.on.hotkeyChanged((e) => {
      apply((e.primary as Hotkey | null) ?? null);
    });
    return () => unsub();
  }, []);
  return label;
}
