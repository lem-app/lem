// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The grid reaches its padding on every side, but for what is left of a cell; a desktop also keeps
// the width of the scrollbar, which a touch screen draws none of.

import { expect, test } from '../lib/fixtures.ts';
import { RES, open, resourceFrame, signIn } from '../lib/rt.ts';
import { shown } from '../lib/screen.ts';

const PAD = 4;
const SCROLLBAR = 14;

for (const c of [
  { name: 'a phone', viewport: { width: 390, height: 844 }, touch: true, bar: 0 },
  { name: 'a desktop', viewport: { width: 1280, height: 720 }, touch: false, bar: SCROLLBAR },
]) {
  test.describe(c.name, () => {
    test.use({
      viewport: c.viewport,
      hasTouch: c.touch,
      deviceScaleFactor: c.touch ? 3 : 1,
      // Firefox has no isMobile; hasTouch alone gives it a coarse pointer.
      isMobile: async ({ browserName }, use) => use(c.touch && browserName !== 'firefox'),
    });

    test('the terminal fills its pane', async ({ page }) => {
      await signIn(page);
      await open(page, RES.termA);
      const f = await resourceFrame(page, RES.termA);
      await expect(f.locator('.lem-test-rows')).toContainText('$');
      // The workspace is still laid out as the terminal's first text shows.
      await expect(async () => {
        const pane = await f.evaluate(() => ({ width: innerWidth, height: document.body.clientHeight }));
        const { box, cols, rows } = await shown(f);
        const right = pane.width - box.left - box.width - PAD - c.bar;
        const bottom = pane.height - box.top - box.height - PAD;
        expect({ left: box.left, top: box.top }).toEqual({ left: PAD, top: PAD });
        expect(right, 'left over on the right').toBeGreaterThanOrEqual(0);
        expect(right, 'left over on the right').toBeLessThan(box.width / cols);
        expect(bottom, 'left over at the bottom').toBeGreaterThanOrEqual(0);
        expect(bottom, 'left over at the bottom').toBeLessThan(box.height / rows);
      }).toPass({ timeout: 15_000 });
      expect(await f.evaluate(() => getComputedStyle(document.querySelector('.xterm-scrollable-element > .scrollbar.vertical')!).display === 'none')).toBe(c.touch);
    });
  });
}

// Chromium only: CDP can change the pointer of a page that is open.
test('a pointer that changes with the page open is laid out for', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'CDP changes the pointer');
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  const { cols } = await shown(f);
  const touch = async (enabled: boolean) => {
    for (const to of [page, f]) {
      const cdp = await page.context().newCDPSession(to).catch(() => null);
      await cdp?.send('Emulation.setTouchEmulationEnabled', { enabled });
    }
    await expect.poll(() => f.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(enabled);
  };
  await touch(true);
  await expect.poll(async () => (await shown(f)).cols, 'the width of the scrollbar is not used').toBeGreaterThan(cols);
  await touch(false);
  await expect.poll(async () => (await shown(f)).cols, 'the scrollbar has no width of its own').toBe(cols);
});
