/**
 * SignInScreen — gates the entire app when no user is signed in (Figma light
 * "Signin" / "Signin-loading" designs).
 *
 * Architecture: sign-in is OUTSIDE the onboarding wizard. Signing out returns
 * here, but does NOT rewind the wizard — permissions are machine-scoped, so a
 * user who has already finished onboarding doesn't see those steps again on the
 * next sign-in.
 *
 * UX:
 *   - A single photo-card with the Google CTA ("Sign in to continue").
 *     Google's account chooser handles disambiguation, so we don't pin a hint
 *     email to the URL.
 *   - While the loopback flow is open, the CTA reads "Opening browser…" and a
 *     "Cancel" pill appears (aborts the 120 s loopback so the user isn't stuck).
 *   - If the backend env is unconfigured, the missing-var list is surfaced as a
 *     diagnostics banner.
 */

import { useEffect, useState } from 'react';
import logoUrl from '@/assets/home/twinmind-logo.svg';
import googleUrl from '@/assets/onboarding/google.svg';
import logoWhiteUrl from '@/assets/onboarding/twinmind-logo-white.svg';
import { GlassPhotoCard } from '@/components/ui/glass-photo-card';
import { OnboardingCardButton } from '@/components/ui/onboarding-card-button';
import { track } from '@/lib/analytics';

interface SignInScreenProps {
  /** Names of env vars the backend needs but doesn't have. Null when config is fine. */
  readonly configMissing: readonly string[] | null;
}

export function SignInScreen({ configMissing }: SignInScreenProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const configBroken = configMissing && configMissing.length > 0;

  // One view event per mount — the "Sign-in shown" signal.
  useEffect(() => {
    track('sign_in_viewed');
  }, []);

  const handleSignIn = async () => {
    track('sign_in_clicked');
    setBusy(true);
    setError(null);
    try {
      const r = await window.electronAPI.auth.signIn();
      if (!r.ok) {
        if (r.error === 'cancelled') {
          setError('Sign-in cancelled. Try again when you’re ready.');
        } else if (r.error === 'config_missing') {
          setError('TwinMind backend is not configured. See the diagnostics below.');
        } else if (r.error === 'network') {
          setError('Could not reach the TwinMind backend. Check your connection.');
        } else {
          setError(r.message ?? 'Sign-in failed. Please try again.');
        }
      }
      // On success, main.ts broadcasts AUTH_STATE_CHANGED and App re-routes.
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = () => {
    track('sign_in_cancel_clicked');
    void window.electronAPI.auth.cancelSignIn().catch(() => {});
  };

  return (
    <div
      data-testid="sign-in-screen"
      className="app-bg-dim font-sans antialiased flex h-screen flex-col text-foreground"
    >
      {/* Top bar — flush over the hidden macOS title bar (OS draws the
          traffic-lights top-left). The whole bar is the window drag handle. */}
      <header className="flex items-center justify-end px-5 pt-4 pb-4 [-webkit-app-region:drag]">
        <img src={logoUrl} alt="TwinMind" className="h-[26px] w-auto shrink-0" />
      </header>

      <main className="flex flex-1 items-center justify-center px-6 pb-10">
        <GlassPhotoCard className="flex flex-col items-center gap-[62px] px-4 pt-[62px] pb-8">
          <div className="flex flex-col items-center gap-8">
            <img src={logoWhiteUrl} alt="TwinMind" className="h-[48px] w-20" />
            <div className="flex flex-col items-center gap-4 text-center">
              <h1 className="font-serif text-[36px] leading-none text-white">
                Welcome to TwinMind
              </h1>
              <p className="text-sm leading-[140%] text-[#9FA6B5]">
                Sign in to dictate and record meetings.
                <br />
                Everything stays private to your account.
              </p>
            </div>
          </div>

          <div className="flex w-full flex-col items-center gap-4">
            <OnboardingCardButton
              data-testid="sign-in-button"
              onClick={handleSignIn}
              disabled={busy || !!configBroken}
              icon={
                busy ? undefined : <img src={googleUrl} alt="" aria-hidden className="size-5" />
              }
            >
              {busy ? 'Opening browser…' : 'Sign in to continue'}
            </OnboardingCardButton>

            {busy ? (
              // The 120 s loopback timeout is generous (2FA + slow typing), but
              // a distracted user shouldn't have to wait it out. Cancel aborts
              // the loopback server; signIn() then resolves `cancelled` and the
              // finally clause re-enables the form.
              <button
                type="button"
                data-testid="sign-in-cancel-button"
                onClick={handleCancel}
                className="flex h-[58px] w-full max-w-[366px] items-center justify-center rounded-full border border-white/40 bg-white/20 text-[18px] font-medium text-white transition-colors hover:bg-white/30 [-webkit-app-region:no-drag]"
              >
                Cancel
              </button>
            ) : null}

            {configBroken ? (
              <div className="w-full max-w-[366px] rounded-xl border border-amber-300/40 bg-black/40 p-4 text-xs text-amber-200 backdrop-blur-sm">
                <div className="font-medium">Backend not configured.</div>
                <div className="mt-1 text-amber-300/80">Missing environment variables:</div>
                <ul className="mt-2 list-disc pl-5 font-mono text-amber-100">
                  {configMissing!.map((name) => (
                    <li key={name}>{name}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            {error ? (
              <div className="w-full max-w-[366px] rounded-xl border border-rose-300/40 bg-black/40 p-3 text-xs text-rose-200 backdrop-blur-sm">
                {error}
              </div>
            ) : null}
          </div>
        </GlassPhotoCard>
      </main>
    </div>
  );
}
