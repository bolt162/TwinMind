/**
 * Notification-window entry point. Mounts the in-app meeting-detection toast
 * into the `NotificationWindow` (see `src/main/NotificationWindow.ts`).
 */

import React from 'react';
import { createRoot } from 'react-dom/client';
import '../styles.css';
// Inter — the notification banners are designed in Inter (Figma). Loaded here
// (not globally) so the font ships with the notify window; weights 400/500/600
// cover the title (600), "& open TwinMind" (500), and the time/subtitle (400).
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import { NotifyApp } from './NotifyApp';

const root = document.getElementById('root');
if (!root) throw new Error('Notify: #root not found');
createRoot(root).render(
  <React.StrictMode>
    <NotifyApp />
  </React.StrictMode>,
);
