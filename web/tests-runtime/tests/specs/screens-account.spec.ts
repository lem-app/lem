// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// The sidebar's foot and the phone's top bar, the account menu closed and
// open, for design review. Not a test. Skipped unless RT_SCREENS=1:
//
//   scripts/preview.sh screens-account
//
// Images: account-<width>-<state>.png under results/screens/preview/
// (scripts/preview.sh copies them out).

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, open, setGlobalHooks, signIn } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 240_000 });

const OUT = './results/screens/preview';

test.afterEach(async () => {
  await setGlobalHooks([]);
});

/** The sidebar's foot, or the phone's top bar; and the whole window. */
async function snap(page: Page, name: string, phone: boolean) {
  await page.waitForTimeout(300);
  const vp = page.viewportSize() ?? { width: 1280, height: 800 };
  const clip = phone
    ? { x: 0, y: 0, width: vp.width, height: 360 }
    : { x: 0, y: vp.height - 380, width: 520, height: 380 };
  await page.screenshot({ path: `${OUT}/account-${name}.png`, clip });
  await page.screenshot({ path: `${OUT}/account-${name}-full.png` });
}

test('the account menu, closed and open', async ({ page }) => {
  await setGlobalHooks(['panes']);
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.termA);
  await snap(page, '1280-closed', false);
  await page.getByRole('button', { name: /^Account menu/ }).click();
  await expect(page.getByRole('menu')).toBeVisible();
  await snap(page, '1280-open', false);
  await page.keyboard.press('Escape');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${D}/apps`);
  await expect(page.getByRole('button', { name: /^Account menu/ })).toBeVisible();
  await snap(page, '390-closed', true);
  await page.getByRole('button', { name: /^Account menu/ }).click();
  await expect(page.getByRole('menu')).toBeVisible();
  await snap(page, '390-open', true);
});
