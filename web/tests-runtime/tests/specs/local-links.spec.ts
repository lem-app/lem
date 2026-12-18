// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A link to the machine itself in a terminal (localhost:PORT, bare or with http://), pressed with
// Ctrl (Cmd on a Mac) or tapped: the machine's app for that port opens beside the terminal, and
// with none the dashboard asks, once, before it makes one. A plain click opens nothing.

import { expect, test } from '../lib/fixtures.ts';
import { ask, oneRow, shell } from '../lib/local-link.ts';
import { RES, contentFrame, hostPrint, tab } from '../lib/rt.ts';
import { clickText } from '../lib/term-hook.ts';
import { Finger, cellOf } from '../lib/touch.ts';

test('a pressed localhost link opens the machine’s app for that port beside the terminal', async ({ page }) => {
  const f = await shell(page);
  await hostPrint(RES.termA, '\r\n  Local:   localhost:8080/admin\r\n');
  await expect(f.locator('.lem-test-rows')).toContainText('localhost:8080/admin');
  // A plain click is the terminal's: nothing opens.
  await clickText(f, 'localhost:8080/admin');
  await page.waitForTimeout(500);
  await expect(tab(page, RES.a1)).toHaveCount(0);
  await clickText(f, 'localhost:8080/admin', { mod: 'Control' });
  await expect(tab(page, RES.a1)).toHaveCount(1, { timeout: 15_000 });
  // The app's page loads (at /: a pane's app frame takes no first path), not a pane that waits.
  await contentFrame(page, RES.a1);
  await expect(ask(page)).toHaveCount(0);
});

test('with no app on the port, the dashboard asks first and makes nothing on Cancel', async ({ page }) => {
  const f = await shell(page);
  await hostPrint(RES.termA, '\r\n  dev server on http://127.0.0.1:5173/\r\n');
  await expect(f.locator('.lem-test-rows')).toContainText('127.0.0.1:5173');
  await clickText(f, '127.0.0.1:5173', { mod: 'Control' });
  await expect(ask(page)).toContainText(/Open port 5173 on alpha as an app\?|Nothing is running on port 5173 on alpha\./);
  await oneRow(page);
  await ask(page).getByRole('button', { name: /^(Cancel|Dismiss)$/ }).click();
  await expect(ask(page)).toHaveCount(0);
});

test.describe('on a phone', () => {
  // Only CDP's touches are trusted, and the frame sends a link only for a trusted press.
  test.skip(({ browserName }) => browserName !== 'chromium', 'Chromium only: trusted touches come from CDP');
  test.use({ viewport: { width: 320, height: 640 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });

  test('a tapped localhost link asks once, in the dashboard, on one row', async ({ page, browserName }) => {
    const f = await shell(page, { tap: true });
    await hostPrint(RES.termA, '\r\n  localhost:5173\r\n');
    await expect(f.locator('.lem-test-rows')).toContainText('localhost:5173');
    const finger = await Finger.on(page, f, browserName);
    const at = await cellOf(f, 'localhost:5173', 3);
    await finger.fire('start', [at]);
    await finger.fire('end', [at]);
    await expect(ask(page)).toBeVisible({ timeout: 10_000 });
    // The frame's own question stays down: the dashboard's is the one.
    await expect(f.locator('.lem-link-offer')).toBeHidden();
    await oneRow(page);
  });
});
