// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-files-panel. The Files
// panel over a terminal, at its folder and with a file open from it.

import { expect, test } from '../lib/fixtures.ts';
import { RES, hostPrint, workspace } from '../lib/rt.ts';
import { shell } from '../lib/local-link.ts';
import { viewer } from '../lib/file-viewer.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');

const OUT = './results/screens/preview';
const WIDTHS = (process.env.RT_PREVIEW_WIDTHS || '320,1280').split(',').map(Number);

const cases = WIDTHS.flatMap((w) => ['', 'Solarized Light'].map((theme) => ({ w, theme })));

for (const { w, theme } of cases) {
  const name = theme === '' ? `${w}` : `${w}-light`;
  test.describe(name, () => {
    // A phone's own sizes: rows and controls for a finger.
    if (w < 600) test.use({ hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
    test(`the Files panel at ${name} px`, async ({ page }) => {
      await page.setViewportSize({ width: w, height: w < 600 ? 640 : 800 });
      const f = await shell(page, { tap: w < 600 });
      if (theme !== '') {
        await workspace(page).getByRole('button', { name: `More: ${RES.termA.label}`, exact: true }).click();
        await page.getByRole('menuitem', { name: 'Appearance' }).click();
        const panel = page.getByRole('dialog', { name: 'Appearance' });
        await panel.getByLabel('Theme', { exact: true }).selectOption({ label: theme });
        await panel.getByRole('button', { name: 'Save' }).click();
      }
      await workspace(page).getByRole('button', { name: `More: ${RES.termA.label}`, exact: true }).click();
      await page.getByRole('menuitem', { name: 'Files' }).click();
      await expect(f.locator('.lem-files-name')).toHaveText('~/dev/api');
      await page.waitForTimeout(400);
      await page.screenshot({ path: `${OUT}/files-panel-${name}-folder.png` });
      await f.getByRole('button', { name: 'More: README.md' }).click();
      await f.getByRole('button', { name: 'Hidden files' }).click();
      await f.getByRole('button', { name: 'More: README.md' }).click();
      if (w >= 900) await f.getByRole('button', { name: 'Keep open' }).click();
      await hostPrint(RES.termA, 'moved\r\n$ ');
      await page.waitForTimeout(400);
      await page.screenshot({ path: `${OUT}/files-panel-${name}-actions.png` });
      await f.locator('.lem-files-row').filter({ hasText: 'src/' }).locator('.lem-files-open').click();
      await expect(f.locator('.lem-files-name')).toHaveText('~/dev/api/src');
      await f.locator('.lem-files-row').filter({ hasText: 'app.ts' }).locator('.lem-files-open').click();
      await expect(viewer(f)).toHaveAttribute('data-kind', 'text');
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${OUT}/files-panel-${name}-viewer.png` });
    });
  });
}
