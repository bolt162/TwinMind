/**
 * Main window entry. The full Settings / Sessions / Onboarding UI mounts
 * here. For now this is a thin placeholder; the HUD carries the MVP UX.
 */

import React from 'react';
import { createRoot } from 'react-dom/client';
// Inter is the type family across the light Figma designs. The notify window
// already self-imports these weights; the main window needs them too (400
// regular, 500 medium, 600 semibold cover body / label / heading styles).
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
// Instrument Serif (400) is the display face for the onboarding / sign-in
// photo-card headings ("Welcome to TwinMind", "You're all set"). Only the
// main window uses it; exposed as the `font-serif` utility via styles.css.
import '@fontsource/instrument-serif/400.css';
import '../styles.css';
import { App } from './App';

const root = document.getElementById('root');
if (!root) throw new Error('main: #root not found');
createRoot(root).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
