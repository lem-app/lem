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

// The sidebar and its rail, the account menu closed and open, on Home and
// on Workspaces, and the phone's top bar, for design review. Not a test.
// Skipped unless RT_SCREENS=1:
//
//   scripts/preview.sh screens-account
//
// Images: account-<width>-<state>.png under results/screens/preview/
// (scripts/preview.sh copies them out).

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, accountMenu, go, open, setGlobalHooks, signIn } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 240_000 });

const OUT = './results/screens/preview';

test.afterEach(async () => {
  await setGlobalHooks([]);
});

/** The whole window, and (but on a phone) the sidebar's foot. */
async function snap(page: Page, name: string, phone = false) {
  await page.waitForTimeout(300);
  const vp = page.viewportSize() ?? { width: 1280, height: 800 };
  await page.screenshot({ path: `${OUT}/account-${name}.png` });
  if (!phone)
    await page.screenshot({
      path: `${OUT}/account-${name}-foot.png`,
      clip: { x: 0, y: vp.height - 380, width: 520, height: 380 },
    });
}

async function menu(page: Page, name: string, phone = false) {
  await accountMenu(page).click();
  await expect(page.getByRole('menu')).toBeVisible();
  await snap(page, name, phone);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
}

test('the sidebar, its rail and the account menu', async ({ page }) => {
  await setGlobalHooks(['panes']);
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.termA);
  await snap(page, '1280-workspaces-expanded');
  await menu(page, '1280-workspaces-expanded-open');
  await go(page, '/');
  await snap(page, '1280-home-expanded');

  await page.getByRole('button', { name: 'Hide sidebar' }).click();
  await expect(page.getByTestId('sidebar-rail')).toBeVisible();
  await snap(page, '1280-home-rail');
  await menu(page, '1280-home-rail-open');
  await go(page, '/workspaces');
  await snap(page, '1280-workspaces-rail');
  await menu(page, '1280-workspaces-rail-open');
  await page.getByRole('button', { name: 'Show sidebar' }).click();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${D}/apps`);
  await expect(accountMenu(page)).toBeVisible();
  await snap(page, '390-closed', true);
  await menu(page, '390-open', true);
});
