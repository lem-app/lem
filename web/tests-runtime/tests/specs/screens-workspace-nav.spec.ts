// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-workspace-nav

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, open, setHooks, signIn, phoneMore, workspace } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 240_000 });

const OUT = './results/screens/preview';

async function snap(page: Page, name: string) {
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/workspace-nav-${name}.png` });
}

test('the rail’s Workspaces menu, and a name renamed in place', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.termA);
  await page.getByRole('button', { name: 'New workspace' }).first().click();
  await open(page, RES.termB);

  // The sidebar is hidden below md: the narrowest width with it, and the phone's own chooser.
  for (const width of [1280, 768]) {
    await page.setViewportSize({ width, height: 800 });
    const entry = page.getByTestId('workspace-list-sidebar').locator('[data-ws-entry]').first();
    await entry.locator('button').first().dblclick();
    const field = page.getByRole('textbox', { name: 'Workspace name' });
    await expect(field).toBeFocused();
    await field.fill('build and tests');
    await snap(page, `${width}-rename`);
    await field.fill('x'.repeat(33));
    await snap(page, `${width}-rename-too-long`);
    await page.keyboard.press('Escape');
    await expect(field).toHaveCount(0);

    await page.getByRole('button', { name: 'Hide sidebar' }).click();
    const rail = page.getByTestId('sidebar-rail');
    await rail.getByRole('button', { name: /^Workspaces/ }).click();
    await expect(page.getByRole('menu', { name: 'Workspaces' })).toBeVisible();
    await snap(page, `${width}-rail-menu`);
    await page.keyboard.press('Escape');
    await rail.getByRole('button', { name: 'Show sidebar' }).click();
  }

  await page.setViewportSize({ width: 320, height: 700 });
  await expect(page.getByTestId('phone-back')).toBeVisible();
  await phoneMore(page).click();
  await page.getByRole('menuitem', { name: 'Workspaces' }).click();
  await expect(page.getByRole('menu')).toHaveAccessibleName('Workspaces');
  await snap(page, '320-phone-workspaces');
});

test('no workspaces', async ({ page }) => {
  await signIn(page, 'u1', '/workspaces');
  for (const [width, height] of [
    [1280, 800],
    [768, 1024],
    [390, 844],
    [320, 640],
  ] as const) {
    await page.setViewportSize({ width, height });
    await expect(workspace(page).getByRole('button', { name: 'New workspace' })).toBeVisible();
    await snap(page, `${width}-none`);
  }
});

test('the first read, late and failed', async ({ page }) => {
  await signIn(page, 'u1', '/workspaces');
  const sizes = [
    [1280, 800],
    [390, 844],
  ] as const;
  await setHooks(page, ['workspace-503']);
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await page.goto(`${D}/workspaces`);
    await expect(workspace(page).getByText('Failed to load.')).toBeVisible();
    await snap(page, `${width}-failed`);
  }
  await page.route('**/v1/workspace', () => {});
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await page.goto(`${D}/workspaces`);
    await expect(workspace(page).getByText('Loading…')).toBeVisible();
    await snap(page, `${width}-loading`);
  }
});
