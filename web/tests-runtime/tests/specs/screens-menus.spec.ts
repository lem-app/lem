// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Not a test: screenshots for review, run by scripts/preview.sh screens-menus.

import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { accountMenu, RES, open, signIn, workspace, type Res } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 240_000 });

const OUT = './results/screens/preview';

const head = (page: Page, r: Res) =>
  workspace(page).getByTestId('pane-head').filter({ has: page.getByTestId(`tab-${r.id}`) });

async function split(page: Page, r: Res, how: 'Split right' | 'Split down', then: Res) {
  await head(page, r).getByRole('button', { name: how }).click();
  await expect(workspace(page).getByTestId('empty-pane')).toBeVisible();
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
  const more = (r: Res) => head(page, r).getByRole('button', { name: /^More:/ });
  await shot(page, more(RES.a1), '1440-more-top-row');
  await shot(page, more(RES.termB), '1440-more-bottom-row');
  await shot(page, page.getByRole('button', { name: /^Workspace menu: / }).first(), '1440-workspace-entry');
  await shot(page, accountMenu(page), '1440-account');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('phone-bar')).toBeVisible();
  const shown = workspace(page).getByTestId('pane-head').getByRole('button', { name: /^More:/ });
  await shot(page, shown, '390-more-pane');
  await shot(page, page.getByRole('button', { name: /^Workspace: / }), '390-workspace');
  await shot(page, page.getByRole('button', { name: 'Navigation' }), '390-navigation');
  // Wait out the menus' settle: a chip takes no tap before it.
  await page.waitForTimeout(400);
  await page.getByTestId('pane-chip').filter({ hasText: RES.a2.label }).click();
  await shot(page, head(page, RES.a2).getByRole('button', { name: /^More:/ }), '390-more-bottom-row-pane');
});

test('a pane’s More, and its Move', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.termB);
  await page.getByRole('button', { name: 'New workspace' }).first().click();
  await open(page, RES.termA);
  await split(page, RES.termA, 'Split right', RES.a1);
  for (const [width, height] of [[1280, 800], [320, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(600);
    const trigger = workspace(page).getByTestId('pane-head').getByRole('button', { name: /^More:/ }).first();
    await trigger.click();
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
