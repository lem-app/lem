// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-agent-ask. The question
// about the Claude Code plugin, on a phone and a desktop, in a dark and a light look.

import { expect, test } from '../lib/fixtures.ts';
import { shell } from '../lib/local-link.ts';
import { FRESH, box, menu, press, removePlan, setup, yes } from '../lib/setup.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');

const OUT = './results/screens/preview';
const WIDTHS = (process.env.RT_PREVIEW_WIDTHS || '320,390,1280').split(',').map(Number);

test.afterEach(() => setup(null));

for (const w of WIDTHS) {
  const phone = w < 600;
  for (const theme of ['dark', 'light']) {
    test.describe(`${w} px, ${theme}`, () => {
      test.use({ viewport: { width: w, height: phone ? 640 : 800 }, deviceScaleFactor: phone ? 2 : 1, hasTouch: phone, isMobile: phone });
      test(`the question at ${w} px, ${theme}`, async ({ page }) => {
        const shot = async (name: string) => {
          await page.waitForTimeout(300);
          await page.screenshot({ path: `${OUT}/agent-ask-${w}-${theme}-${name}.png` });
        };
        await page.addInitScript((t) => localStorage.setItem('lem.terminal.look.v1', JSON.stringify({ theme: t === 'light' ? 'lem-light' : 'lem-dark' })), theme);
        await setup({ ...FRESH, state: [FRESH.state, FRESH.state, { state: 'outdated' }], 'plan-remove': { state: 'outdated', plan: removePlan() } });
        const f = await shell(page, { tap: phone });
        const entry = await menu(page);
        await expect(entry).toBeVisible();
        await shot('menu');
        await entry.click();
        await expect(press(f, 'Add')).toBeVisible();
        await shot('add');
        await yes(page, f, 'Add');
        await expect(box(f)).toContainText('Added.');
        await shot('done');
        await press(f, 'Close').click();
        await (await menu(page)).click();
        await expect(press(f, 'Update…')).toBeVisible();
        await shot('outdated');
        await press(f, 'Remove…').click();
        await expect(press(f, 'Remove')).toBeVisible();
        await shot('remove');
      });
    });
  }
}
