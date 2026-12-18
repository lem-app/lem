// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-local-links. The question
// a localhost link in a terminal raises, which stays one row on a phone.

import { expect, test } from '../lib/fixtures.ts';
import { RES, hostPrint } from '../lib/rt.ts';
import { clickText } from '../lib/term-hook.ts';
import { ask, oneRow, shell } from '../lib/local-link.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');

const OUT = './results/screens/preview';
const WIDTHS = (process.env.RT_PREVIEW_WIDTHS || '320,1280').split(',').map(Number);

for (const w of WIDTHS) {
  test(`the question at ${w} px`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: w < 600 ? 640 : 800 });
    const f = await shell(page);
    await hostPrint(RES.termA, '\r\n  Local:   localhost:5173/\r\n');
    await expect(f.locator('.lem-test-rows')).toContainText('localhost:5173');
    await clickText(f, 'localhost:5173', { mod: 'Control' });
    await expect(ask(page)).toBeVisible();
    await page.waitForTimeout(2000);
    await oneRow(page);
    await page.screenshot({ path: `${OUT}/local-link-${w}-ask.png` });
  });
}
