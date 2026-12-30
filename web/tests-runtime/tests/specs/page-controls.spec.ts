// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A frame never covers a control of the page's. On a touch screen a terminal's frame reaches below its
// pane, to the end of the screen: only where nothing of the page's is there.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { DAY, keep, made, now, passkey } from '../lib/lock-history.ts';
import { RES, type Res, accountItem, fullScreen, menusSettled, open, paneItem, resourceFrame, signIn, splitPane, workspace } from '../lib/rt.ts';
import { GRID } from '../lib/screen.ts';

const TABLET = { width: 1106, height: 820 };

/** The page's controls in sight that lie under a frame, and the panes under the end of another's. */
const covered = (page: Page) => page.evaluate(() => {
  // A frame without the keys lets the pointer through, and still hides what it lies over.
  const frames = [...document.querySelectorAll('iframe')].map((el) => ({ el, was: el.style.pointerEvents }));
  for (const { el } of frames) el.style.pointerEvents = 'auto';
  const panes = [...document.querySelectorAll('[data-testid^="slot-"]')].flatMap((el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0) return [];
    const top = document.elementsFromPoint(r.x + r.width / 2, r.y + 20).find((x) => x.tagName === 'IFRAME');
    return top !== undefined && !el.contains(top) ? [el.getAttribute('data-testid')] : [];
  });
  const controls = [...document.querySelectorAll('button, a[href], input, [role="separator"]')].flatMap((el) => {
    // Said to a screen reader, and shown to no one.
    if (el.closest('.sr-only') !== null) return [];
    const r = el.getBoundingClientRect();
    const [x, y] = [r.x + r.width / 2, r.y + r.height / 2];
    if (r.width < 2 || r.height < 2 || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return [];
    return document.elementFromPoint(x, y)?.tagName === 'IFRAME' ? [el.getAttribute('aria-label') ?? el.textContent] : [];
  });
  for (const { el, was } of frames) el.style.pointerEvents = was;
  return [...panes, ...controls];
});

/** Where the terminal's pane ends on the page, and what is left of it below the last row, in rows. */
async function end(page: Page): Promise<{ at: number; left: number }> {
  const f = await resourceFrame(page, RES.termA);
  const top = (await (await f.frameElement()).boundingBox())?.y ?? NaN;
  const { pane, grid, rows } = await f.evaluate((g) => ({
    pane: document.body.clientHeight,
    grid: document.querySelector(g)!.getBoundingClientRect(),
    rows: document.querySelectorAll('.lem-test-rows > div').length,
  }), GRID);
  return { at: Math.round(top + pane), left: (pane - 4 - grid.bottom) / (grid.height / rows) };
}

/** A pass that ends within the day: the page asks for the passkey. */
async function passEnds(page: Page): Promise<void> {
  const m = made([passkey('fbfc3007-154e-4ecc-8c0b-6e020557d7bd', now() - 9 * DAY)], [], DAY / 2);
  await keep(page, m, { lock: m.lock, head: m.heads[0] ?? '', at: now() - DAY, own: [], say: null, freed: false });
  await page.evaluate(() => {
    new BroadcastChannel('lem-lock').postMessage('changed');
    window.dispatchEvent(new Event('focus'));
  });
}

test.describe('on a touch tablet', () => {
  test.use({ viewport: TABLET, hasTouch: true, isMobile: async ({ browserName }, use) => use(browserName !== 'firefox') });

  test.beforeEach(async ({ page }) => {
    await signIn(page);
    await open(page, RES.termA);
    await expect((await resourceFrame(page, RES.termA)).locator('.lem-test-rows')).toContainText('$');
  });

  test('panes to the edges, one over another and side by side', async ({ page }) => {
    await (await accountItem(page, 'Compact')).click();
    await page.keyboard.press('Escape');
    await splitPane(page, RES.termA, 'Split down');
    await open(page, RES.termB);
    await expect.poll(() => covered(page)).toEqual([]);
    // A pane opened later is drawn later: now over the one opened before it.
    await paneItem(page, RES.termB, 'Move');
    await page.getByRole('menuitem', { name: 'Move up', exact: true }).click();
    await menusSettled(page);
    await expect.poll(async () => {
      const at = async (r: Res) => (await page.getByTestId(`slot-${r.id}`).boundingBox())?.y ?? NaN;
      return (await at(RES.termB)) < (await at(RES.termA));
    }).toBe(true);
    await expect.poll(() => covered(page)).toEqual([]);
    await splitPane(page, RES.termA, 'Split right');
    await open(page, RES.a1);
    await expect.poll(() => covered(page)).toEqual([]);
  });

  for (const full of ['page', 'browser'] as const) {
    test(`full screen in the ${full}: the pane fills it, and what the page says under it can be seen and pressed`, async ({ page, browserName }) => {
      test.skip(full === 'browser' && browserName === 'webkit', 'WebKit here has no full screen of an element');
      if (full === 'page') await page.evaluate(() => Object.defineProperty(Document.prototype, 'fullscreenEnabled', { get: () => false }));
      await fullScreen(page, RES.termA);
      await expect(workspace(page)).toHaveAttribute('data-full', full);
      await expect.poll(async () => (await end(page)).at, { message: 'the pane ends with the screen' }).toBe(await page.evaluate(() => innerHeight));
      await expect.poll(async () => (await end(page)).left, { message: 'and its rows with it' }).toBeLessThan(1);
      expect(await covered(page)).toEqual([]);
      await passEnds(page);
      const ending = page.getByTestId('pass-ending');
      await expect(ending).toBeVisible();
      await expect.poll(async () => (await end(page)).at, { message: 'the pane ends above it' }).toBeLessThanOrEqual(Math.round((await ending.boundingBox())!.y));
      await expect.poll(() => covered(page)).toEqual([]);
      await ending.getByRole('button').click({ trial: true });
    });
  }
});
