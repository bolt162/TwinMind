/**
 * Phase 8 — Auto-updater happy path (H1).
 *
 * The packaged-only `electron-updater` flow is disabled in our e2e launches
 * (`app.isPackaged` is false when running `_electron.launch(['main.js'])`),
 * so we force the UpdateService into `ready` state via the `forceUpdateReady`
 * e2e hook. The floating "Update" button is gated purely on
 * `state.phase === 'ready'`, so it mounts the moment we push that state.
 *
 * Clicking Update calls `quitAndInstall`, which in disabled mode
 * short-circuits to `{ ok: false, error: 'not_ready' }` — the click is
 * acknowledged and the button stays put, no app quit. We just assert the
 * button is present + enabled + clickable. The actually-quits flow can only
 * be tested in a packaged build (which the release pipeline verifies manually
 * per the auto-update plan in temp.md).
 */

import { test, expect } from './fixtures/test';

const HAS_SECRET = !!process.env.TWINMIND_E2E_TEST_SECRET;

test.beforeEach(({}, testInfo) => {
  test.skip(!HAS_SECRET, 'TWINMIND_E2E_TEST_SECRET not set');
});

test('H1 update button appears with the forced version and is clickable', async ({ app }) => {
  await app.completeWizard();
  await app.signIn();
  const main = await app.mainPage();

  // The button is gated on phase === 'ready'; confirm it's NOT there before
  // we force ready — sanity check the gate.
  await expect(main.getByTestId('update-button')).toHaveCount(0);

  await app.forceUpdateReady('1.0.99');

  // After forceUpdateReady the broadcast lands; the button mounts in the
  // header (left of View Web). Label is just "Update"; the remote version
  // rides on the data attribute.
  const button = main.getByTestId('update-button');
  await expect(button).toBeVisible();
  await expect(button).toHaveAttribute('data-update-version', '1.0.99');
  await expect(button).toHaveText('Update');

  // Enabled (no recording active, nothing processing, no submit in flight).
  await expect(button).toBeEnabled();
  // Click is accepted; in disabled-mode `quitAndInstall` returns `not_ready`
  // and the renderer flips `submitting` back to false. No app quit.
  await button.click();
  await expect(button).toBeEnabled();
});
