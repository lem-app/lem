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

// How a pane is drawn (the pane with the keys, the empty pane, the chips) at
// a phone's width and a desktop's, for design review. Not a test. Skipped
// unless RT_SCREENS=1:
//
//   scripts/preview.sh screens-panes
//
// Images: panes-<width>-<state>.png under results/screens/preview/.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { accountItem, RES, activate, open, setGlobalHooks, signIn, workspace, type Res } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 240_000 });

const OUT = './results/screens/preview';
const PHONE = { width: 390, height: 844 };
const DESK = { width: 1280, height: 800 };

const head = (page: Page, r: Res) => workspace(page).getByTestId('pane-head').filter({ has: page.getByTestId(`tab-${r.id}`) });

// No blur first: the keys stay in the pane they were given to.
const shot = async (page: Page, name: string) => {
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/panes-${name}.png` });
};

async function view(page: Page, item: string) {
  await (await accountItem(page, item)).click();
  // A choice or an on/off keeps the menu open: closed here (Focus, hiding
  // the sidebar, closed it).
  if ((await page.getByRole('menu').count()) > 0) await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
}

async function split(page: Page, r: Res, how: 'Split right' | 'Split down', then: Res) {
  await head(page, r).getByRole('button', { name: how }).click();
  await expect(workspace(page).getByTestId('empty-pane')).toBeVisible();
  await open(page, then);
}

/** Both styles at the desktop's width; the keys in `keyed`'s pane (the View
 * menu took them). */
async function both(page: Page, name: string, keyed?: Res) {
  for (const style of ['Comfortable', 'Compact']) {
    await view(page, style);
    if (keyed !== undefined) await activate(page, keyed);
    await shot(page, `1280-${name}-${style.toLowerCase()}`);
  }
  await view(page, 'Comfortable');
}

test('panes, state by state', async ({ page }) => {
  await setGlobalHooks(['panes']);
  await page.setViewportSize(DESK);
  await signIn(page, 'u1', '/workspaces');
  await view(page, 'Comfortable');

  // An empty workspace: one empty pane.
  await expect(workspace(page).getByTestId('empty-pane')).toBeVisible();
  await shot(page, '1280-empty');
  await page.setViewportSize(PHONE);
  await shot(page, '390-empty');
  await page.setViewportSize(DESK);

  // One terminal.
  await open(page, RES.termA);
  await both(page, 'single', RES.termA);
  await page.setViewportSize(PHONE);
  await activate(page, RES.termA);
  await shot(page, '390-single');
  await page.setViewportSize(DESK);

  // A split: the empty pane beside a terminal, then two panes.
  await head(page, RES.termA).getByRole('button', { name: 'Split right' }).click();
  await expect(workspace(page).getByTestId('empty-pane')).toBeVisible();
  await both(page, 'empty-split');
  await open(page, RES.termB);
  await both(page, 'split', RES.termA);

  // 2x2, the keys in the bottom right.
  await split(page, RES.termA, 'Split down', RES.a1);
  await split(page, RES.termB, 'Split down', RES.a2);
  await both(page, '2x2', RES.a2);

  // A phone: the chips and the one pane shown.
  await page.setViewportSize(PHONE);
  await activate(page, RES.a2);
  await shot(page, '390-chips');
});
