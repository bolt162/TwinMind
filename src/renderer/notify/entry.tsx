/**
 * Notification-window entry point. Mounts the in-app meeting-detection toast
 * into the `NotificationWindow` (see `src/main/NotificationWindow.ts`).
 */

import React from 'react';
import { createRoot } from 'react-dom/client';
import '../styles.css';
import { NotifyApp } from './NotifyApp';

const root = document.getElementById('root');
if (!root) throw new Error('Notify: #root not found');
createRoot(root).render(
  <React.StrictMode>
    <NotifyApp />
  </React.StrictMode>,
);
