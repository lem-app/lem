// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Not a test: screenshots for review, run by scripts/preview.sh screens-appearance-preview.

import { expect, test } from '../lib/fixtures.ts';
import { signIn } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 240_000 });

const OUT = './results/screens/preview';

test('the terminal preview in Settings, in a light and a dark page', async ({ page }) => {
  for (const scheme of ['light', 'dark'] as const) {
    for (const [w, h] of [
      [1280, 800],
      [320, 640],
    ] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: w, height: h });
      await signIn(page);
      await page.goto(`${page.url().split('/').slice(0, 3).join('/')}/settings/appearance`);
      const preview = page.getByRole('img', { name: 'Terminal preview' });
      await expect(preview).toBeVisible();
      // The terminal's own theme follows the page's here, so each picture shows a light and a dark one.
      await page.getByLabel("Follow the device's light or dark").check();
      await preview.scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${OUT}/appearance-preview-${w}-${scheme}.png` });
      await page.getByLabel('Dark theme', { exact: true }).selectOption({ label: 'Tokyo Night' });
      await page.getByLabel('Light theme', { exact: true }).selectOption({ label: 'Catppuccin Latte' });
      await page.getByLabel('Size', { exact: true }).fill('18');
      await page.getByLabel('Padding', { exact: true }).fill('16');
      await page.getByRole('combobox', { name: 'Cursor', exact: true }).selectOption('bar');
      await preview.scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${OUT}/appearance-preview-${w}-${scheme}-changed.png` });
      await page.evaluate(() => localStorage.clear());
    }
  }
});
