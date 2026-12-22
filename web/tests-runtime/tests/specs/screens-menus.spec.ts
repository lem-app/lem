// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Not a test: screenshots for review, run by scripts/preview.sh screens-menus.

import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { accountMenu, RES, open, signIn, workspace, type Res, phoneShow, splitPane, paneName, choosePane, paneMenu, phoneMore } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 240_000 });

const OUT = './results/screens/preview';

const head = (page: Page, r: Res) =>
  workspace(page).getByTestId('pane-head').filter({ has: page.getByTestId(`tab-${r.id}`) });

async function split(page: Page, r: Res, how: 'Split right' | 'Split down', then: Res) {
  await splitPane(page, r, how);
  await open(page, then);
}

async function shot(page: Page, trigger: Locator, name: string) {
  await trigger.click();
  await expect(page.getByRole('menu')).toBeVisible();
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/menus-${name}.png` });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
}

test('the menus, open', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.termA);
  await split(page, RES.termA, 'Split right', RES.a1);
  await split(page, RES.termA, 'Split down', RES.termB);
  await split(page, RES.a1, 'Split down', RES.a2);
  for (const [r, row] of [[RES.a1, 'top'], [RES.termB, 'bottom']] as const) {
    await choosePane(page, r);
    await shot(page, paneName(page, r), `1440-more-${row}-row`);
  }
  await shot(page, page.getByRole('button', { name: /^Workspace menu: / }).first(), '1440-workspace-entry');
  await shot(page, accountMenu(page), '1440-account');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('phone-back')).toBeVisible();
  await shot(page, phoneMore(page), '390-more-pane');
  await page.waitForTimeout(400);
  await phoneShow(page, RES.a2);
  await shot(page, paneName(page, RES.a2), '390-more-bottom-row-pane');
});

test('the menu of a pane’s name, and its Move', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.termB);
  await page.getByRole('button', { name: 'New workspace' }).first().click();
  await open(page, RES.termA);
  await split(page, RES.termA, 'Split right', RES.a1);
  for (const [width, height] of [[1280, 800], [320, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(600);
    if (width > 767) await paneMenu(page, RES.termA);
    else await phoneMore(page).click();
    await expect(page.getByRole('menu')).toBeVisible();
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${OUT}/pane-more-${width}.png` });
    const move = page.getByRole('menuitem', { name: 'Move', exact: true });
    if ((await move.count()) === 0) continue;
    await move.click();
    await expect(page.getByRole('menu', { name: 'Move', exact: true })).toBeVisible();
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${OUT}/pane-more-${width}-move.png` });
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
  }
});
