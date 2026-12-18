// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-file-viewer. The viewer a
// path in a terminal opens, with a text file and with one it cannot show.

import { expect, test } from '../lib/fixtures.ts';
import { clickText } from '../lib/term-hook.ts';
import { shell } from '../lib/local-link.ts';
import { barOneRow, print, viewer } from '../lib/file-viewer.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');

const OUT = './results/screens/preview';
const WIDTHS = (process.env.RT_PREVIEW_WIDTHS || '320,1280').split(',').map(Number);

for (const w of WIDTHS) {
  test(`the viewer at ${w} px`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: w < 600 ? 640 : 800 });
    const f = await shell(page);
    await print(f, '\r\nsrc/app.ts:42:7 - error TS2322\r\n./dump.bin\r\n', './dump.bin');
    await clickText(f, 'src/app.ts:42', { mod: 'Control' });
    await expect(viewer(f)).toHaveAttribute('data-kind', 'text');
    await barOneRow(f);
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${OUT}/file-viewer-${w}-text.png` });
    await page.keyboard.press('Escape');
    await clickText(f, './dump.bin', { mod: 'Control' });
    await expect(viewer(f)).toHaveAttribute('data-kind', 'large');
    await barOneRow(f);
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${OUT}/file-viewer-${w}-large.png` });
  });
}
