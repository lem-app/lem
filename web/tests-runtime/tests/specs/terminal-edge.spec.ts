// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Between the grid and the edge of its pane the colours of the cells beside it go on: a program that
// paints its own background has no border in the theme's, and a shell has the theme's all round.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, hostPrint, open, resourceFrame, setTheme, signIn } from '../lib/rt.ts';
import { ROWS_ON, shown } from '../lib/screen.ts';

const DARK = '#0a0a0a';
const LIGHT = '#fafafa';
const BAR = '#3465a4';
const sgr = (hex: string) => `\x1b[48;2;${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(';')}m`;
/** Paints every cell in bg, and the last row in bar. */
const paint = (rows: number, bg: string, bar = bg) => `${sgr(bg)}\x1b[2J${sgr(bar)}\x1b[${rows};1H\x1b[2K\x1b[H`;
const NO_CURSOR = '\x1b[?25l';
const ALTERNATE = '\x1b[?1049h';

type Colours = Record<string, string[]>;
type Box = { x: number; y: number; width: number; height: number };

/** The colours on the screen in each part of clip, which are CSS pixels from its top left; an edge
 * between two device pixels takes the one outside the grid. */
async function coloursIn(page: Page, clip: Box, parts: Record<string, Box>): Promise<Colours> {
  const png = (await page.screenshot({ clip, scale: 'device' })).toString('base64');
  return page.evaluate(
    async ({ png, parts, width }) => {
      const img = await createImageBitmap(new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))]));
      const at = new OffscreenCanvas(img.width, img.height).getContext('2d') as OffscreenCanvasRenderingContext2D;
      at.drawImage(img, 0, 0);
      const k = img.width / width;
      const out: Record<string, string[]> = {};
      for (const [name, b] of Object.entries(parts)) {
        const x = Math.ceil(b.x * k), y = Math.ceil(b.y * k);
        const d = at.getImageData(x, y, Math.floor((b.x + b.width) * k) - x, Math.floor((b.y + b.height) * k) - y).data;
        const seen = new Set<string>();
        for (let i = 0; i < d.length; i += 4) seen.add(`#${[0, 1, 2].map((j) => (d[i + j] as number).toString(16).padStart(2, '0')).join('')}`);
        out[name] = [...seen].sort();
      }
      return out;
    },
    { png, parts, width: clip.width },
  );
}

/** Between the grid and each edge of the pane; corner: the bottom right one. */
async function ring(page: Page): Promise<Colours> {
  const f = await resourceFrame(page, RES.termA);
  const { box: g } = await shown(f);
  const pane = await (await f.frameElement()).boundingBox();
  if (pane === null) throw new Error('the terminal is not laid out');
  // The frame of a phone's terminal reaches below the page.
  pane.height = Math.min(pane.height, (await page.evaluate(() => innerHeight)) - pane.y);
  const right = { x: g.left + g.width, width: pane.width - g.left - g.width };
  const bottom = { y: g.top + g.height, height: pane.height - g.top - g.height };
  return coloursIn(page, pane, {
    top: { x: g.left, width: g.width, y: 0, height: g.top },
    bottom: { x: g.left, width: g.width, ...bottom },
    left: { x: 0, width: g.left, y: g.top, height: g.height },
    right: { ...right, y: g.top, height: g.height },
    corner: { ...right, ...bottom },
  });
}

const all = (c: string): Colours => ({ top: [c], bottom: [c], left: [c], right: [c], corner: [c] });

for (const c of [
  { name: 'a phone', viewport: { width: 390, height: 844 }, touch: true },
  { name: 'a desktop', viewport: { width: 1280, height: 720 }, touch: false },
]) {
  test.describe(c.name, () => {
    test.use({
      viewport: c.viewport,
      hasTouch: c.touch,
      // Chromium draws a frame of another site at 1 whatever is asked here, and enlarges it blurred.
      deviceScaleFactor: async ({ browserName }, use) => use(c.touch && browserName !== 'chromium' ? 3 : 1),
      isMobile: async ({ browserName }, use) => use(c.touch && browserName !== 'firefox'),
    });

    for (const t of [
      { theme: 'Solarized Light', ground: ROWS_ON ? '#000000' : '#fdf6e3', program: DARK },
      { theme: 'Tokyo Night', ground: ROWS_ON ? '#000000' : '#1a1b26', program: LIGHT },
    ]) {
      test(`${t.theme}: a program's own background reaches the edges, and a shell keeps the theme's`, async ({ page }) => {
        await signIn(page);
        await setTheme(page, t.theme);
        await open(page, RES.termA);
        const f = await resourceFrame(page, RES.termA);
        await expect(f.locator('.lem-test-rows')).toContainText('$');
        const looks = (message: string, want: Colours) => expect.poll(() => ring(page), { message }).toEqual(want);
        // Inside the grid: a letter at its edge is drawn a pixel over the padding.
        await hostPrint(RES.termA, '\x1b[2J\x1b[2;2H$ ');
        await looks('a shell', all(t.ground));
        const { rows } = await shown(f);
        await hostPrint(RES.termA, NO_CURSOR + ALTERNATE + paint(rows, t.program));
        await looks('a program with a background of its own', all(t.program));
        await hostPrint(RES.termA, paint(rows, t.program, BAR));
        await looks('its bar in the last row', {
          ...all(t.program), bottom: [BAR], corner: [BAR], left: [BAR, t.program].sort(), right: [BAR, t.program].sort(),
        });
        await hostPrint(RES.termA, `\x1b[0m\x1b[?1049l\x1b[2J\x1b[${rows};1H${sgr(BAR)} ~ \x1b[0m > `);
        await looks('a prompt with a colour, on the last row', { ...all(t.ground), left: [BAR, t.ground].sort() });
      });
    }
  });
}

// Chromium only: CDP can set the insets env(safe-area-inset-*) reads.
test.describe("a phone's home indicator", () => {
  const PAGE = { width: 390, height: 844 };
  const INDICATOR = 34;
  test.use({ viewport: PAGE, hasTouch: true, isMobile: async ({ browserName }, use) => use(browserName !== 'firefox') });
  test.skip(({ browserName }) => browserName !== 'chromium', 'CDP sets the safe-area insets');

  for (const t of [
    { theme: 'Solarized Light', ground: ROWS_ON ? '#000000' : '#fdf6e3', program: DARK },
    { theme: 'Tokyo Night', ground: ROWS_ON ? '#000000' : '#1a1b26', program: LIGHT },
  ]) {
    test(`${t.theme}: from the last row to the end of the page and below it is the terminal's, and no row is there`, async ({ page }) => {
      const cdp = await page.context().newCDPSession(page);
      // (Not in Playwright's CDP types.)
      await (cdp.send as (m: string, p: object) => Promise<unknown>)('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: INDICATOR } });
      await signIn(page);
      await setTheme(page, t.theme);
      await open(page, RES.termA);
      const f = await resourceFrame(page, RES.termA);
      await expect(f.locator('.lem-test-rows')).toContainText('$');
      const el = await f.frameElement();
      const { box, rows } = await shown(f);
      const pane = await el.boundingBox();
      if (pane === null) throw new Error('the terminal is not laid out');
      const end = pane.y + box.top + box.height;
      expect(end, 'the last row is clear of the indicator').toBeLessThanOrEqual(PAGE.height - INDICATOR);
      expect(end, 'and no row is missing above it').toBeGreaterThan(PAGE.height - INDICATOR - 4 - box.height / rows);
      const strip = { x: 0, y: Math.ceil(end), width: PAGE.width, height: PAGE.height - Math.ceil(end) };
      const looks = (message: string, colour: string) =>
        expect.poll(() => coloursIn(page, strip, { all: { ...strip, y: 0 } }), { message }).toEqual({ all: [colour] });
      await hostPrint(RES.termA, '\x1b[2J\x1b[2;2H$ ');
      await looks('a shell', t.ground);
      await hostPrint(RES.termA, NO_CURSOR + ALTERNATE + paint(rows, t.program));
      await looks('a program with a background of its own', t.program);
      await hostPrint(RES.termA, paint(rows, t.program, BAR));
      await looks('its bar in the last row', BAR);
      // The part below the page, brought into sight.
      await page.evaluate(() => { document.querySelector<HTMLElement>('#root > div')!.style.transform = 'translateY(-120px)'; });
      await looks('and below the page', BAR);
    });
  }
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: async ({ browserName }, use) => use(browserName !== 'firefox') });

  // Safari on an iPhone cuts the terminal where the document ends.
  test('the document is as long as the terminal, and does not scroll', async ({ page }) => {
    await signIn(page);
    await open(page, RES.termA);
    const el = await (await resourceFrame(page, RES.termA)).frameElement();
    const pane = await el.boundingBox();
    if (pane === null) throw new Error('the terminal is not laid out');
    expect(pane.y + pane.height, 'it reaches below the page').toBeGreaterThan(844 + 100);
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeGreaterThanOrEqual(pane.y + pane.height);
    await page.evaluate(() => scrollTo(0, 100));
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
  });
});
