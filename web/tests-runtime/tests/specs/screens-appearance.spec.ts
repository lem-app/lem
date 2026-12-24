// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Not a test: screenshots for review, run by scripts/preview.sh screens-appearance.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, hostPrint, open, resourceFrame, signIn, setTheme } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 240_000 });

const OUT = './results/screens/preview';
const COLOURS = Array.from({ length: 8 }, (_, i) => `\x1b[3${i}m colour ${i} \x1b[9${i}m bright ${i} \x1b[0m`).join('\r\n');

test('a live terminal in each theme, and Settings', async ({ page }) => {
  for (const [w, h] of [
    [1280, 800],
    [390, 844],
    [320, 640],
  ] as const) {
    await page.setViewportSize({ width: w, height: h });
    await signIn(page);
    await open(page, RES.termA);
    const f = await resourceFrame(page, RES.termA);
    await expect(f.locator('.lem-test-rows')).toContainText('$');
    await hostPrint(RES.termA, `ls --color\r\n${COLOURS}\r\n$ `);
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${OUT}/appearance-${w}-lem-dark.png` });
    await setTheme(page, 'Catppuccin Latte');
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${OUT}/appearance-${w}-latte.png` });
    await setTheme(page, 'Tokyo Night');
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${OUT}/appearance-${w}-tokyo.png` });
    await page.goto(`${page.url().split('/').slice(0, 3).join('/')}/settings/appearance`);
    await expect(page.getByRole('heading', { name: 'Terminal' })).toBeVisible();
    await page.getByRole('heading', { name: 'Terminal' }).scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${OUT}/appearance-${w}-settings.png` });
  }
});
