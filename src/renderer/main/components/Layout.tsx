/**
 * Layout — top-level shell for the main window (Figma light design).
 *
 * Four stacked regions over the app gradient:
 *   1. Top bar     — sits flush at y=0 over a hidden macOS title bar. The OS
 *                    traffic-lights overlay the top-left; "View all memories"
 *                    + the TwinMind logo are right-aligned on the same row.
 *                    The whole bar is a drag region (the window has no title
 *                    bar to grab); interactive children opt out via no-drag.
 *   2. Tab nav     — a white segmented pill (Home / Dictations / Notes /
 *                    Settings) sitting on a tinted track.
 *   3. Content     — the active tab, scrolling under a sticky bottom bar.
 *   4. Bottom bar  — "Ask me anything", a global affordance that opens the
 *                    web app (same destination as "View all memories").
 *
 * The Home tab's id is still `'recording'` for IPC stability — the
 * NAVIGATE_TAB push channel and `MAIN_SHOW_HOME` handler all reference that
 * string. Only the user-visible label and icon changed when the tab was
 * repurposed from a control panel into a landing page.
 */

import type { ComponentType, ReactNode } from 'react';
import { cn } from './cn';
import { ArrowUpRight, Home, Mic, Settings as SettingsIcon } from 'lucide-react';
import { UpdateButton } from './UpdateButton';
import { Button } from '@/components/ui/button';
import { track } from '@/lib/analytics';
import logoUrl from '@/assets/home/twinmind-logo.svg';
import sparkleUrl from '@/assets/home/sparkle.svg';

export type Tab = 'recording' | 'dictations' | 'meetings' | 'settings';

interface LayoutProps {
  readonly tab: Tab;
  readonly onTabChange: (t: Tab) => void;
  readonly children: ReactNode;
}

const TABS: ReadonlyArray<{
  id: Tab;
  label: string;
  icon: ComponentType<{ className?: string }>;
}> = [
  { id: 'recording', label: 'Home', icon: Home },
  { id: 'dictations', label: 'Dictations', icon: Mic },
  // Tab id stays 'meetings' for IPC stability (NAVIGATE_TAB etc.); only the
  // user-visible label + icon changed — same pattern as Home being 'recording'.
  // Icon is the vertical "capture notes" equalizer bars (matches Figma + the
  // HUD's Capture Notes button), not a horizontal align glyph.
  { id: 'meetings', label: 'Notes', icon: CaptureNotesBars },
  { id: 'settings', label: 'Settings', icon: SettingsIcon },
];

export function Layout({ tab, onTabChange, children }: LayoutProps) {
  const openWebApp = () => {
    void window.electronAPI.main.openWebApp().catch(() => {});
  };

  return (
    <div
      data-testid="app-layout"
      className="app-bg font-sans antialiased flex h-screen flex-col text-foreground"
    >
      {/* Top bar — flush to the top over the hidden title bar. The empty left
          area (under the OS traffic-lights) doubles as the window drag handle;
          interactive children mark themselves no-drag. */}
      <header className="flex items-center justify-end gap-3 px-5 pt-4 pb-4 [-webkit-app-region:drag]">
        {/* Renders only when an update is ready; sits left of View All Memories. */}
        <UpdateButton className="[-webkit-app-region:no-drag]" />
        <Button
          variant="outline"
          size="sm"
          data-testid="view-web-button"
          onClick={() => {
            track('view_all_memories_clicked');
            openWebApp();
          }}
          className="h-9 gap-1 rounded-full border-primary/40 px-3 text-[13px] font-medium text-primary hover:bg-primary/5 [-webkit-app-region:no-drag]"
          aria-label="View all memories on the web"
        >
          View all memories
          <ArrowUpRight className="size-3.5" />
        </Button>
        <img src={logoUrl} alt="TwinMind" className="h-[26px] w-auto shrink-0" />
      </header>

      {/* Tab nav — white segmented pill on a tinted track. Full-bleed bottom
          divider (1px rgba(11,79,117,0.1)) separates it from the content, per
          the Figma frame. 16px above + below the pill gives the 32px gaps. */}
      <nav className="border-b border-primary/10 px-5 pt-4 pb-4">
        <div className="flex items-center gap-1 rounded-full bg-primary/10 p-2">
          {TABS.map(({ id, label, icon: Icon }) => {
            const active = tab === id;
            return (
              <button
                key={id}
                type="button"
                data-testid={`tab-${id}`}
                data-active={active ? 'true' : 'false'}
                onClick={() => {
                  if (!active) track('tab_changed', { tab: id });
                  onTabChange(id);
                }}
                className={cn(
                  'flex h-9 flex-1 items-center justify-center gap-1.5 rounded-full px-4 text-sm font-medium text-primary transition-colors',
                  active ? 'bg-card shadow-sm' : 'hover:bg-card/60',
                )}
              >
                <Icon className="size-4" />
                {label}
              </button>
            );
          })}
        </div>
      </nav>

      <main className="flex-1 overflow-y-auto px-5 pt-4 pb-2">{children}</main>

      {/* Global bottom bar — fades content out beneath it, opens the web app.
          White fade (Figma "Bottom Bar" fill): solid white at the bottom up to
          63%, fading to transparent by 98%. Taller top padding gives the fade
          room to mask scrolling content above the pill. */}
      <footer className="bg-[linear-gradient(0deg,#FFFFFF_63%,rgba(255,255,255,0)_98%)] px-4 pt-8 pb-4">
        <button
          type="button"
          data-testid="ask-anything-button"
          onClick={() => {
            track('ask_anything_clicked');
            openWebApp();
          }}
          className="flex w-full items-center justify-between rounded-full border border-[#9FA6B5] bg-card py-2.5 pl-4 pr-2.5 shadow-[3px_3px_30px_0_rgba(107,114,128,0.12)] transition-colors hover:bg-secondary/40"
          aria-label="Ask me anything — open the web app"
        >
          <span className="flex items-center gap-1.5">
            <img src={sparkleUrl} alt="" aria-hidden className="size-[15px]" />
            <span className="ai-text text-[15px] font-semibold tracking-tight">
              Ask me anything
            </span>
          </span>
          <span className="flex size-7 items-center justify-center rounded-full text-primary">
            <ArrowUpRight className="size-4" />
          </span>
        </button>
      </footer>
    </div>
  );
}

/**
 * Three vertical bars (short-tall-short) — the "capture notes" equalizer mark,
 * matching the Figma Notes tab and the HUD's Capture Notes button. `bg-current`
 * so the bars inherit the tab's text color. Sized by the `className` the nav
 * passes (size-4) to match the other tab icons' footprint.
 */
function CaptureNotesBars({ className }: { className?: string }) {
  return (
    <span
      className={cn('inline-flex shrink-0 items-center justify-center gap-[1.5px]', className)}
      aria-hidden
    >
      <span className="block w-[1.5px] rounded-full bg-current" style={{ height: 7 }} />
      <span className="block w-[1.5px] rounded-full bg-current" style={{ height: 13 }} />
      <span className="block w-[1.5px] rounded-full bg-current" style={{ height: 7 }} />
    </span>
  );
}
