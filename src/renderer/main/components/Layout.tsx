/**
 * Layout — top-level shell for the main window (Figma light design).
 *
 * Three stacked regions over the app gradient:
 *   1. Top bar     — "View all memories" pill + TwinMind logo, right-aligned.
 *                    The macOS traffic-lights at top-left are OS-drawn; we
 *                    leave that corner empty rather than render fake dots.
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
import { AlignRight, ArrowUpRight, Home, Mic, Settings as SettingsIcon } from 'lucide-react';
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
  { id: 'meetings', label: 'Notes', icon: AlignRight },
  { id: 'settings', label: 'Settings', icon: SettingsIcon },
];

export function Layout({ tab, onTabChange, children }: LayoutProps) {
  const openWebApp = () => {
    void window.electronAPI.main.openWebApp().catch(() => {});
  };

  return (
    <div
      data-testid="app-layout"
      className="app-bg font-sans flex h-screen flex-col text-foreground"
    >
      {/* Top bar — left corner reserved for OS traffic-lights; actions right. */}
      <header className="flex items-center justify-end gap-3 px-5 py-4">
        {/* Renders only when an update is ready; sits left of View All Memories. */}
        <UpdateButton />
        <Button
          variant="outline"
          size="sm"
          data-testid="view-web-button"
          onClick={() => {
            track('view_all_memories_clicked');
            openWebApp();
          }}
          className="h-9 gap-1 rounded-full border-primary/40 px-3 text-[13px] font-medium text-primary hover:bg-primary/5"
          aria-label="View all memories on the web"
        >
          View all memories
          <ArrowUpRight className="size-3.5" />
        </Button>
        <img src={logoUrl} alt="TwinMind" className="h-[26px] w-auto shrink-0" />
      </header>

      {/* Tab nav — white segmented pill on a tinted track. */}
      <nav className="px-5">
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
                  'flex h-9 flex-1 items-center justify-center gap-1.5 rounded-full px-4 text-sm font-medium transition-colors',
                  active
                    ? 'bg-card text-primary shadow-sm'
                    : 'text-primary/70 hover:text-primary',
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

      {/* Global bottom bar — fades content out beneath it, opens the web app. */}
      <footer className="bg-gradient-to-t from-background via-background to-transparent px-4 pt-4 pb-4">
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
