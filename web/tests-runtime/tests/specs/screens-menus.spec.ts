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

// The Workspaces view's menus open (LEM_PANES on), for design review. Not a
// test. Skipped unless RT_SCREENS=1:
//
//   scripts/preview.sh screens-menus
//
// Images: menus-<width>-<menu>.png under results/screens/preview/
// (scripts/preview.sh copies them out).

import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, open, setGlobalHooks, signIn, workspace, type Res } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 240_000 });

const OUT = './results/screens/preview';

test.afterEach(async () => {
  await setGlobalHooks([]);
});

const head = (page: Page, r: Res) =>
  workspace(page).getByTestId('pane-head').filter({ has: page.getByTestId(`tab-${r.id}`) });

async function split(page: Page, r: Res, how: 'Split right' | 'Split down', then: Res) {
  await head(page, r).getByRole('button', { name: how }).click();
  await expect(workspace(page).getByTestId('empty-pane')).toBeVisible();
  await open(page, then);
}

/** Opens the menu of `trigger`, takes the picture, closes it. */
async function shot(page: Page, trigger: Locator, name: string) {
  await trigger.click();
  await expect(page.getByRole('menu')).toBeVisible();
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/menus-${name}.png` });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
}

test('the menus, open', async ({ page }) => {
  await setGlobalHooks(['panes']);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.termA);
  await split(page, RES.termA, 'Split right', RES.a1);
  await split(page, RES.termA, 'Split down', RES.termB);
  await split(page, RES.a1, 'Split down', RES.a2);
  const more = (r: Res) => head(page, r).getByRole('button', { name: /^More:/ });
  await shot(page, more(RES.a1), '1440-more-top-row');
  await shot(page, more(RES.termB), '1440-more-bottom-row');
  await shot(page, page.getByRole('button', { name: /^Workspace menu: / }).first(), '1440-workspace-entry');
  await shot(page, page.getByRole('button', { name: 'View' }).first(), '1440-view');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('phone-bar')).toBeVisible();
  const shown = workspace(page).getByTestId('pane-head').getByRole('button', { name: /^More:/ });
  await shot(page, shown, '390-more-pane');
  await shot(page, page.getByRole('button', { name: /^Workspace: / }), '390-workspace');
  await shot(page, page.getByRole('button', { name: 'Navigation' }), '390-navigation');
  // A bottom-row pane, chosen with its chip (after the menus' settle).
  await page.waitForTimeout(400);
  await page.getByTestId('pane-chip').filter({ hasText: RES.a2.label }).click();
  await shot(page, head(page, RES.a2).getByRole('button', { name: /^More:/ }), '390-more-bottom-row-pane');
});
