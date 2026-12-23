// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-pane-picker.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { entry, layoutSettled, showWorkspace } from '../lib/panes.ts';
import { RES, open, paneHead, signIn, splitOpen, splitPane, workspace } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 240_000 });

const OUT = './results/screens/preview';
const DESK = { width: 1280, height: 800 };
const WIDTHS = [1280, 768, 390, 320];

const empty = (page: Page) => workspace(page).getByTestId('empty-pane');

async function pressRow(page: Page, label: string) {
  await layoutSettled(page);
  await empty(page).getByRole('listitem').filter({ hasText: label }).getByRole('button').first().click();
}

async function shots(page: Page, name: string) {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: width < 768 ? 720 : 800 });
    // wait-ok: a picture of the layout once its transitions have run
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${OUT}/picker-${name}-${width}.png` });
  }
  await page.setViewportSize(DESK);
}

test('the list in an empty pane, and a pane live in another workspace', async ({ page }) => {
  await page.setViewportSize(DESK);
  await signIn(page);
  await open(page, RES.termA);
  await splitOpen(page, RES.termA, RES.a1);
  await page.getByRole('button', { name: 'New workspace' }).first().click();
  await expect(empty(page).getByRole('button', { name: 'Go to shell +1' })).toHaveCount(2);
  await shots(page, 'list');

  await pressRow(page, 'app one');
  await expect(paneHead(page, RES.a1)).toBeVisible();
  await showWorkspace(page, 0);
  await expect(workspace(page).getByTestId('pane-elsewhere')).toBeVisible();
  await paneHead(page, RES.a1).getByTestId('pane-name').click();
  await page.keyboard.press('Escape');
  await shots(page, 'away');
  await entry(page, 1).getByRole('button', { name: /^Workspace menu:/ }).click();
  await page.getByRole('menuitem', { name: 'Rename…' }).click();
  await page.getByRole('dialog').getByRole('textbox').fill('Release candidate and its logs');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await shots(page, 'away-long-name');

  await showWorkspace(page, 1);
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const label of ['app two', 'app three', 'shell', 'shell']) {
    await splitPane(page, RES.a1, label === 'app two' ? 'Split right' : 'Split down');
    await pressRow(page, label);
    await expect(empty(page)).toHaveCount(0);
  }
  await splitPane(page, RES.a1, 'Split down');
  await expect(empty(page).getByText('Nothing else to open.')).toBeVisible();
  await shots(page, 'nothing-left');
});
