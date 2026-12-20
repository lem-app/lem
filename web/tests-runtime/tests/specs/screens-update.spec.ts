// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-update

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, setHooks, signIn } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 240_000 });

const OUT = './results/screens/preview';
const ALPHA = RES.termA.machine;

async function snap(page: Page, name: string) {
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/update-${name}.png` });
}

for (const width of [320, 1280]) {
  test(`updating a machine at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width < 600 ? 720 : 800 });
    await signIn(page, 'u1', '/machines');
    await setHooks(page, [`engine:${ALPHA}:lem-0.2.2`, `engine:${RES.termB.machine}:lem-0.2.1`, 'latest:v0.2.3']);
    await page.goto(`${D}/machines`);
    const row = page.getByRole('list', { name: 'Machines' }).getByRole('listitem').filter({ hasText: 'alpha' });
    await expect(row.getByRole('button', { name: 'Update' })).toBeVisible();
    await snap(page, `${width}-list`);
    // beta's engine is too old for the button: its hover must still reach the right edge.
    await page.getByRole('list', { name: 'Machines' }).getByRole('listitem').filter({ hasText: 'beta' }).hover();
    await snap(page, `${width}-hover-row`);
    await row.getByRole('button', { name: 'Update' }).hover();
    await snap(page, `${width}-hover-button`);
    await row.getByRole('button', { name: 'Update' }).click();
    const d = page.getByRole('dialog', { name: 'Update alpha' });
    await expect(d).toBeVisible();
    await snap(page, `${width}-dialog`);
    await d.getByRole('button', { name: 'Update to v0.2.3' }).click();
    await expect(row.getByRole('status')).toContainText('Updating to v0.2.3');
    await snap(page, `${width}-updating`);
    await expect(row.getByRole('status')).toHaveText('Updated to v0.2.3', { timeout: 20_000 });
    await snap(page, `${width}-done`);
    await setHooks(page, [`engine:${ALPHA}:lem-0.2.2`, 'latest:v0.2.3', 'update-busy']);
    await page.goto(`${D}/machines`);
    await row.getByRole('button', { name: 'Update' }).click();
    await page.getByRole('dialog', { name: 'Update alpha' }).getByRole('button', { name: 'Update to v0.2.3' }).click();
    await expect(row.getByRole('alert')).toBeVisible();
    await snap(page, `${width}-failed`);
    await page.goto(`${D}/machines/${ALPHA}`);
    await expect(page.getByRole('region', { name: 'Engine update' })).toBeVisible();
    await snap(page, `${width}-machine-page`);
  });
}
