/**
 * OnboardingFlow — multi-step PERMISSIONS wizard (Figma light design).
 *
 * Steps: welcome → mic → audioCapture → accessibility → hotkey, then a
 * non-dismissible "You're all set" modal over the hotkey screen.
 *
 * Sign-in is NOT part of onboarding — it gates the entire app at SignInScreen.
 * Signing out returns the user to SignInScreen but does NOT rewind the wizard
 * (permissions are macOS-scoped, so the wizard's gate is too).
 *
 * Gating: the Microphone step's "Next" stays disabled until the grant lands
 * (mic is required to record). Audio capture and Accessibility are optional, so
 * their "Next" is always enabled and effectively acts as "Skip" — the blue
 * "Enable…" action on the card fires the actual OS request.
 *
 * The modal's "Open TwinMind" calls `onComplete`, which fires WIZARD_COMPLETE.
 */

import { FN_ONLY_HOTKEY, formatHotkey, type Hotkey } from '@core/hotkey/HotkeyTypes';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import logoUrl from '@/assets/home/twinmind-logo.svg';
import featureCloudUrl from '@/assets/onboarding/feature-cloud.svg';
import featureMicUrl from '@/assets/onboarding/feature-mic.svg';
import featureShieldUrl from '@/assets/onboarding/feature-shield.svg';
import permAudioUrl from '@/assets/onboarding/perm-audio.svg';
import permMicUrl from '@/assets/onboarding/perm-mic.svg';
import logoWhiteUrl from '@/assets/onboarding/twinmind-logo-white.svg';
import { GlassPhotoCard } from '@/components/ui/glass-photo-card';
import { OnboardingCardButton } from '@/components/ui/onboarding-card-button';
import { PermissionCard } from '@/components/ui/permission-card';
import { WizardNextButton } from '@/components/ui/wizard-next-button';
import { track } from '@/lib/analytics';
import { HotkeyCaptureField } from '../components/HotkeyCaptureField';
import type { Settings } from '../hooks/useSettings';

type Step = 'welcome' | 'mic' | 'audioCapture' | 'accessibility' | 'hotkey';

interface OnboardingFlowProps {
  readonly onComplete: () => Promise<void> | void;
}

export function OnboardingFlow({ onComplete }: OnboardingFlowProps) {
  const [step, setStep] = useState<Step>('welcome');
  const [allSet, setAllSet] = useState(false);

  const advance = (next: Step) => setStep(next);

  // One view event per step entry — the per-step "shown" signal.
  useEffect(() => {
    track('onboarding_step_viewed', { step });
  }, [step]);

  return (
    // While the "You're all set" modal is up the wizard is in its terminal
    // 'done' state (the modal renders over the hotkey screen) — surface that
    // on the step attribute so callers/tests can observe the final state.
    <div
      data-testid="onboarding-flow"
      data-onboarding-step={allSet ? 'done' : step}
      className="contents"
    >
      {step === 'welcome' && <WelcomeStep onNext={() => advance('mic')} />}
      {step === 'mic' && <MicStep onNext={() => advance('audioCapture')} />}
      {step === 'audioCapture' && <AudioCaptureStep onNext={() => advance('accessibility')} />}
      {step === 'accessibility' && <AccessibilityStep onNext={() => advance('hotkey')} />}
      {step === 'hotkey' && <HotkeyStep onNext={() => setAllSet(true)} />}
      {allSet && <AllSetModal onComplete={onComplete} />}
    </div>
  );
}

/* ─── Shared chrome ──────────────────────────────────────────────────────── */

/** Top bar with the right-aligned logo; doubles as the window drag handle. */
function TopBar() {
  return (
    <header className="flex items-center justify-end px-5 pt-4 pb-4 [-webkit-app-region:drag]">
      <img src={logoUrl} alt="TwinMind" className="h-[26px] w-auto shrink-0" />
    </header>
  );
}

/** Light permission/hotkey screen: top bar, top-aligned content, pinned footer. */
function WizardScreen({ children, footer }: { children: ReactNode; footer: ReactNode }) {
  return (
    <div className="app-bg font-sans antialiased flex h-screen flex-col text-foreground">
      <TopBar />
      <main className="flex flex-1 flex-col gap-10 px-[30px] pt-6">{children}</main>
      <footer className="px-5 pb-5 pt-3">{footer}</footer>
    </div>
  );
}

/** Photo-card screen (welcome): top bar + a vertically-centered glass card.
 *  Uses the dimmed gradient (`app-bg-dim`) to match the Figma Welcome frame. */
function CenteredCardScreen({ children }: { children: ReactNode }) {
  return (
    <div className="app-bg-dim font-sans antialiased flex h-screen flex-col text-foreground">
      <TopBar />
      <main className="flex flex-1 items-center justify-center px-6 pb-10">{children}</main>
    </div>
  );
}

/** Left-aligned title + subtitle block above a permission/hotkey card. Shares
 *  the card's max-width + centering, so the text sits flush with the card's
 *  left edge. */
function Heading({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div className="mx-auto flex w-full max-w-[480px] flex-col items-start gap-2 text-left">
      <h1 className="text-2xl font-semibold text-primary">{title}</h1>
      <p className="text-base font-medium leading-[140%] text-[#727588]">{subtitle}</p>
    </div>
  );
}

/* ─── Permission steps ───────────────────────────────────────────────────── */

type ReadKind = 'mic' | 'audioCapture' | 'accessibility';
type Grant = 'granted' | 'denied' | 'not_determined';

/**
 * Reads the OS grant for `kind` on mount and polls every 1s while mounted, so
 * an out-of-app grant/revoke (flipping the toggle in System Settings) reflects
 * here within a second. Fires `onboarding_permission_granted` once on the
 * transition into 'granted'.
 */
function useGrant(kind: ReadKind): readonly [Grant, (g: Grant) => void] {
  const [grant, setGrant] = useState<Grant>('not_determined');
  const prev = useRef<Grant>('not_determined');

  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      try {
        const r = await window.electronAPI.permissions.read({ kind });
        if (cancelled) return;
        const g: Grant =
          r.grant === 'granted'
            ? 'granted'
            : r.grant === 'not_determined'
              ? 'not_determined'
              : 'denied'; // 'denied' | 'unavailable'
        setGrant(g);
      } catch {
        /* ignore transient IPC errors */
      }
    };
    void tick();
    const id = setInterval(tick, 1000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [kind]);

  useEffect(() => {
    if (grant === 'granted' && prev.current !== 'granted') {
      track('onboarding_permission_granted', { kind });
    }
    prev.current = grant;
  }, [grant, kind]);

  return [grant, setGrant] as const;
}

/** Shared presentational shell for the three permission steps. */
function PermissionStepView({
  step,
  title,
  subtitle,
  iconSrc,
  helper,
  actionLabel,
  granted,
  onAction,
  onNext,
  nextEnabled,
  grantTestId,
  nextTestId,
}: {
  step: Step;
  title: string;
  subtitle: string;
  iconSrc: string;
  helper: string;
  actionLabel: string;
  granted: boolean;
  onAction: () => void;
  onNext: () => void;
  nextEnabled: boolean;
  grantTestId: string;
  nextTestId: string;
}) {
  return (
    <WizardScreen
      footer={
        <WizardNextButton
          data-testid={nextTestId}
          disabled={!nextEnabled}
          onClick={() => {
            track('onboarding_next_clicked', { step });
            onNext();
          }}
        >
          Next
        </WizardNextButton>
      }
    >
      <Heading title={title} subtitle={subtitle} />
      <PermissionCard
        iconSrc={iconSrc}
        granted={granted}
        helper={helper}
        actionLabel={actionLabel}
        actionTestId={grantTestId}
        onAction={onAction}
        className="mx-auto w-full max-w-[480px]"
      />
    </WizardScreen>
  );
}

function MicStep({ onNext }: { onNext: () => void }) {
  // Tri-state grant — 'denied' and 'not_determined' need different click
  // behavior (see `request`). 'unavailable' collapses into 'denied' (same
  // remediation: flip the toggle in System Settings).
  const [grant, setGrant] = useGrant('mic');
  const [requesting, setRequesting] = useState(false);

  // not_determined → askForMediaAccess shows the OS prompt; denied → that call
  // silently returns false WITHOUT a prompt (macOS rule once the user has
  // chosen deny), so we deep-link to Privacy → Microphone instead. The 1s poll
  // catches the flip and reaches 'granted' without a re-click.
  const request = async () => {
    track('onboarding_permission_enable_clicked', {
      kind: 'mic',
      action: grant === 'denied' ? 'open_settings' : 'request',
    });
    setRequesting(true);
    try {
      if (grant === 'denied') {
        await window.electronAPI.permissions.openSystemSettings({ kind: 'mic' });
        return;
      }
      const r = await window.electronAPI.permissions.requestMic();
      setGrant(r.granted ? 'granted' : 'denied');
    } finally {
      setRequesting(false);
    }
  };

  return (
    <PermissionStepView
      step="mic"
      title="Microphone access"
      subtitle="Allow TwinMind to access microphone"
      iconSrc={permMicUrl}
      helper="Required to record your voice"
      actionLabel={requesting ? 'Opening…' : 'Enable microphone'}
      granted={grant === 'granted'}
      onAction={request}
      onNext={onNext}
      nextEnabled={grant === 'granted'}
      grantTestId="onboarding-mic-grant"
      nextTestId="onboarding-mic-next"
    />
  );
}

function AudioCaptureStep({ onNext }: { onNext: () => void }) {
  const [grant, setGrant] = useGrant('audioCapture');
  const [requesting, setRequesting] = useState(false);

  // not_determined → fire the OS prompt. denied → deep-link to the Privacy pane.
  const request = async () => {
    track('onboarding_permission_enable_clicked', {
      kind: 'audioCapture',
      action: grant === 'not_determined' ? 'request' : 'open_settings',
    });
    setRequesting(true);
    try {
      if (grant === 'not_determined') {
        const r = await window.electronAPI.permissions.requestAudioCapture();
        setGrant(r.granted ? 'granted' : 'denied');
      } else {
        await window.electronAPI.permissions.openSystemSettings({ kind: 'audioCapture' });
      }
    } finally {
      setRequesting(false);
    }
  };

  return (
    <PermissionStepView
      step="audioCapture"
      title="Audio access (Meeting mode)"
      subtitle="Allow TwinMind to access system audio"
      iconSrc={permAudioUrl}
      helper={'MacOS will show its "Audio Capture" prompt.'}
      actionLabel={requesting ? 'Opening…' : 'Enable system audio'}
      granted={grant === 'granted'}
      onAction={request}
      onNext={onNext}
      // Optional permission: Next always proceeds (acts as Skip).
      nextEnabled
      grantTestId="onboarding-audiocap-grant"
      nextTestId="onboarding-audiocap-next"
    />
  );
}

function AccessibilityStep({ onNext }: { onNext: () => void }) {
  const [grant] = useGrant('accessibility');
  const [requesting, setRequesting] = useState(false);

  // Surfaces the prompt + registers TwinMind in the TCC list AND opens the
  // Accessibility pane. The user just flips the toggle; the 1s poll mirrors it.
  const request = async () => {
    track('onboarding_permission_enable_clicked', { kind: 'accessibility', action: 'request' });
    setRequesting(true);
    try {
      await window.electronAPI.permissions.requestAccessibility();
    } finally {
      setRequesting(false);
    }
  };

  return (
    <PermissionStepView
      step="accessibility"
      title="Accessibility (Dictation paste + hotkey)"
      subtitle="TwinMind needs this to paste dictations and run hotkeys"
      // Figma uses the microphone glyph on this card too; matching the design.
      iconSrc={permMicUrl}
      helper="Required for auto-paste and global hotkeys"
      actionLabel={requesting ? 'Opening…' : 'Grant access'}
      granted={grant === 'granted'}
      onAction={request}
      onNext={onNext}
      // Optional permission: Next always proceeds (acts as Skip).
      nextEnabled
      grantTestId="onboarding-accessibility-grant"
      nextTestId="onboarding-accessibility-next"
    />
  );
}

/* ─── Welcome step ───────────────────────────────────────────────────────── */

function WelcomeStep({ onNext }: { onNext: () => void }) {
  return (
    <CenteredCardScreen>
      <GlassPhotoCard className="flex flex-col items-center gap-8 px-4 py-8">
        <img src={logoWhiteUrl} alt="TwinMind" className="h-[33px] w-[54px]" />
        <div className="flex flex-col items-center gap-2 text-center">
          <h1 className="font-serif text-[36px] leading-none text-white">Welcome to TwinMind</h1>
          <p className="text-sm leading-[140%] text-[#CED3DB]">
            Real-time dictation + meeting transcription on your mac
          </p>
        </div>

        <ul className="flex w-full flex-col gap-4">
          <FeatureRow icon={featureShieldUrl}>
            Audio never leaves your machine without consent.
          </FeatureRow>
          <FeatureRow icon={featureCloudUrl}>
            Everything works offline; transcripts upload when you’re back online
          </FeatureRow>
          <FeatureRow icon={featureMicUrl}>
            A floating mic button stays accessible across all spaces.
          </FeatureRow>
        </ul>

        <OnboardingCardButton
          data-testid="onboarding-welcome-next"
          onClick={() => {
            track('onboarding_get_started_clicked');
            onNext();
          }}
        >
          Get started
        </OnboardingCardButton>
      </GlassPhotoCard>
    </CenteredCardScreen>
  );
}

/** One welcome feature line: a white circle + orange glyph + white copy. */
function FeatureRow({ icon, children }: { icon: string; children: ReactNode }) {
  return (
    <li className="flex items-center gap-4">
      <span className="flex size-[30px] shrink-0 items-center justify-center rounded-full bg-white">
        <img src={icon} alt="" aria-hidden className="size-[18px]" />
      </span>
      <span className="text-sm leading-[140%] text-[#FFFDFC]">{children}</span>
    </li>
  );
}

/* ─── Hotkey step ────────────────────────────────────────────────────────── */

function HotkeyStep({ onNext }: { onNext: () => void }) {
  // Seed both hotkeys from the persisted values. Dictation defaults to Fn (null
  // renders as "Fn"); meeting defaults to right ⌥ (a concrete value the store
  // injects).
  const [primary, setPrimary] = useState<Hotkey | null>(null);
  const [meeting, setMeeting] = useState<Hotkey | null>(null);

  useEffect(() => {
    void window.electronAPI.settings
      .get()
      .then((s) => {
        const hk = (s as { hotkeys?: { primary?: Hotkey | null; meeting?: Hotkey | null } })
          .hotkeys;
        setPrimary(hk?.primary ?? null);
        setMeeting(hk?.meeting ?? null);
      })
      .catch(() => {
        /* not signed in or transient; the defaults are fine */
      });
  }, []);

  // Persist immediately on capture — exactly like SettingsPage. Read the full
  // settings object back so we merge against the source of truth, then write
  // the changed field. main re-binds live off the resulting HOTKEY_CHANGED.
  const saveField = async (field: 'primary' | 'meeting', next: Hotkey | null) => {
    if (field === 'primary') setPrimary(next);
    else setMeeting(next);
    track('onboarding_hotkey_changed', { field });
    try {
      const current = (await window.electronAPI.settings.get()) as Settings;
      const merged = {
        ...current,
        hotkeys: { ...(current.hotkeys as Record<string, unknown> | undefined), [field]: next },
      } as Settings;
      await window.electronAPI.settings.set(merged);
    } catch {
      /* transient IPC error; the field keeps the local value and the user can retry */
    }
  };

  return (
    <WizardScreen
      footer={
        <WizardNextButton
          data-testid="onboarding-hotkey-next"
          onClick={() => {
            track('onboarding_next_clicked', { step: 'hotkey' });
            onNext();
          }}
        >
          Next
        </WizardNextButton>
      }
    >
      <Heading
        title="Choose your hotkeys"
        subtitle="Choose your preferred shortcuts for using TwinMind"
      />
      <div className="mx-auto flex w-full max-w-[480px] flex-col gap-10">
        <HotkeyCard
          title="Dictation"
          helper="Hold Fn key for short dictation, double tap for hands free mode"
        >
          <HotkeyCaptureField
            value={primary}
            onChange={(v) => saveField('primary', v)}
            testId="onboarding-hotkey-dictation"
            conflictWith={meeting}
            conflictRole="capture notes"
          />
        </HotkeyCard>
        <HotkeyCard
          title="Capture notes (meeting)"
          helper="Double-tap Right ⌥ key to start capturing, single-tap to stop"
        >
          <HotkeyCaptureField
            value={meeting}
            onChange={(v) => saveField('meeting', v)}
            emptyLabel="None"
            testId="onboarding-hotkey-meeting"
            conflictWith={primary ?? FN_ONLY_HOTKEY}
            conflictRole="dictation"
          />
        </HotkeyCard>
      </div>
    </WizardScreen>
  );
}

/** White card pairing a label + helper with its hotkey capture field. */
function HotkeyCard({
  title,
  helper,
  children,
}: {
  title: string;
  helper: string;
  children: ReactNode;
}) {
  return (
    <div className="flex items-center gap-8 rounded-2xl border border-card-border bg-card p-4 shadow-[4px_4px_32px_0_rgba(128,115,107,0.12)]">
      <div className="flex flex-1 flex-col gap-2">
        <h3 className="text-base font-semibold text-[#0F0F12]">{title}</h3>
        <p className="text-xs font-medium leading-[140%] text-[#727588]">{helper}</p>
      </div>
      {children}
    </div>
  );
}

/* ─── "You're all set" modal ─────────────────────────────────────────────── */

function AllSetModal({ onComplete }: { onComplete: () => Promise<void> | void }) {
  // Pull the configured hotkeys for the friendly summary line. Optional — if
  // settings haven't loaded yet we fall back to the defaults ("Fn" / "Right ⌥").
  const [primary, setPrimary] = useState<Hotkey | null>(null);
  const [meeting, setMeeting] = useState<Hotkey | null>(null);

  useEffect(() => {
    track('onboarding_all_set_shown');
    void window.electronAPI.settings
      .get()
      .then((s) => {
        const hk = (s as { hotkeys?: { primary?: Hotkey | null; meeting?: Hotkey | null } })
          .hotkeys;
        setPrimary(hk?.primary ?? null);
        setMeeting(hk?.meeting ?? null);
      })
      .catch(() => {
        /* defaults are fine */
      });
  }, []);

  const dictationLabel = primary ? formatHotkey(primary) : 'Fn';
  const meetingLabel = meeting ? formatHotkey(meeting) : 'Right ⌥';

  return (
    // Non-dismissible: a full scrim with no outside-click / Esc handler — the
    // only way out is "Open TwinMind".
    <div
      role="dialog"
      aria-modal="true"
      aria-label="You're all set"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-6"
    >
      <GlassPhotoCard className="flex flex-col items-center gap-[62px] px-4 pt-[62px] pb-8">
        <div className="flex flex-col items-center gap-4 text-center">
          <span className="text-[36px] leading-[120%]">🎉</span>
          <h2 className="font-serif text-[36px] leading-none text-white">You’re all set</h2>
          <p className="text-base leading-[140%] text-white">
            Hold {dictationLabel} to dictate, <span className="font-medium">{meetingLabel}</span> to
            capture notes
          </p>
        </div>
        <OnboardingCardButton
          data-testid="onboarding-done-button"
          onClick={() => {
            track('onboarding_completed');
            void onComplete();
          }}
        >
          Open TwinMind
        </OnboardingCardButton>
      </GlassPhotoCard>
    </div>
  );
}
