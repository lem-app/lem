// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A link to the machine itself in a terminal (localhost:PORT, bare or with http://), pressed with
// Ctrl (Cmd on a Mac): the machine's app for that port opens beside the terminal, and with none
// the dashboard asks before it makes one. A plain click opens nothing.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, hostPrint, open, resourceFrame, signIn, tab } from '../lib/rt.ts';
import { clickText } from '../lib/term-hook.ts';

async function shell(page: Page): Promise<Frame> {
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  return f;
}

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
  await expect(page.getByTestId('link-ask')).toHaveCount(0);
});

test('with no app on the port, the dashboard asks first and makes nothing on Cancel', async ({ page }) => {
  const f = await shell(page);
  await hostPrint(RES.termA, '\r\n  dev server on http://127.0.0.1:5173/\r\n');
  await expect(f.locator('.lem-test-rows')).toContainText('127.0.0.1:5173');
  await clickText(f, '127.0.0.1:5173', { mod: 'Control' });
  const ask = page.getByTestId('link-ask');
  await expect(ask).toContainText(/Open port 5173 on alpha as an app\?|Nothing is running on port 5173 on alpha\./);
  await ask.getByRole('button', { name: /^(Cancel|Dismiss)$/ }).click();
  await expect(ask).toHaveCount(0);
});
