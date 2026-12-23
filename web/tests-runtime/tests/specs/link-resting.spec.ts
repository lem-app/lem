// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The screen changes under a pointer that rests: what a Ctrl+click opens, and what the pointer is
// said to be over, is what is shown there now. Said for both of the terminal page's renderers.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { print, viewer } from '../lib/file-viewer.ts';
import { shell } from '../lib/local-link.ts';
import { RES, hostFile, hostPrint } from '../lib/rt.ts';
import { ROWS_ON, shown } from '../lib/screen.ts';

const OLD = 'https://old.test/page';
const NEW = 'https://new.test/page';
const HOME = '\x1b[2J\x1b[H';
/** Rewrites one row, and no other. */
const row = (y: number, text: string) => `\x1b[${y};1H\x1b[2K${text}\x1b[20;1H`;

async function terminal(page: Page, rows: boolean): Promise<Frame> {
  if (rows) {
    await page.context().addInitScript(() => {
      if (location.pathname === '/__bb/term') localStorage.setItem('lem.term.rows.v1', 'on');
    });
  }
  const f = await shell(page);
  await screen(f, `${HOME}ready`, 'ready');
  expect((await shown(f)).by).toBe(rows ? 'rows' : 'xterm');
  await f.evaluate(() => {
    const w = window as unknown as { __opened: string[] };
    w.__opened = [];
    window.open = (u?: string | URL) => {
      w.__opened.push(String(u));
      return null;
    };
  });
  return f;
}

const opened = (f: Frame) => f.evaluate(() => (window as unknown as { __opened: string[] }).__opened.splice(0));
const text = async (f: Frame) => (await shown(f)).lines.join('\n');

/** Prints, and waits until `has` is on the screen and drawn. */
async function screen(f: Frame, bytes: string, has: string): Promise<void> {
  await hostPrint(RES.termA, bytes);
  await expect.poll(() => text(f)).toContain(has);
  await f.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
}

async function at(f: Frame, x: number, y: number): Promise<{ x: number; y: number }> {
  const s = await shown(f);
  const frame = await (await f.frameElement()).boundingBox();
  if (frame === null) throw new Error('the frame is not drawn');
  return {
    x: frame.x + s.box.left + ((x - 0.5) * s.box.width) / s.cols,
    y: frame.y + s.box.top + ((y - 0.5) * s.box.height) / s.rows,
  };
}

async function rest(page: Page, f: Frame, x: number, y: number, steps = 1): Promise<void> {
  const p = await at(f, x, y);
  await page.mouse.move(p.x, p.y, { steps });
}

/** Where the pointer is: it is not moved. */
async function press(page: Page): Promise<void> {
  await page.keyboard.down('Control');
  await page.mouse.down();
  await page.mouse.up();
  await page.keyboard.up('Control');
}

/** The address the pointer is said to be over, the first line of the terminal's title. */
const said = (f: Frame) => f.evaluate(() => document.querySelector('.xterm')?.closest('[title]')?.getAttribute('title')?.split('\n')[0] ?? null);

for (const rows of ROWS_ON ? [true] : [false, true]) {
  test.describe(rows ? 'drawn from rows' : 'drawn by xterm.js', () => {
    test('a link printed under the pointer is said and opens', async ({ page }) => {
      const f = await terminal(page, rows);
      await rest(page, f, 5, 5);
      await screen(f, row(5, NEW), NEW);
      await press(page);
      expect(await opened(f)).toEqual([NEW]);
      await screen(f, row(5, OLD), OLD);
      await expect.poll(() => said(f)).toBe(OLD);
    });

    test('a link printed on the pointer’s row, beside it, opens once the pointer is moved along to it', async ({ page }) => {
      const f = await terminal(page, rows);
      await rest(page, f, 60, 5);
      await screen(f, row(5, NEW), NEW);
      await rest(page, f, 5, 5, 4);
      await press(page);
      expect(await opened(f)).toEqual([NEW]);
    });

    test('a link scrolled under the pointer is said and opens, and one scrolled away does not', async ({ page }) => {
      const f = await terminal(page, rows);
      const lines = (await shown(f)).rows;
      await screen(f, `${HOME}${OLD}\r\nplain\r\n${NEW}\r\n${'filler\r\n'.repeat(lines - 4)}full`, 'full');
      await rest(page, f, 5, 1);
      await expect.poll(() => said(f)).toBe(OLD);
      await screen(f, '\r\nfirst', 'first');
      await expect.poll(() => said(f)).toBe(null);
      await press(page);
      expect(await opened(f)).toEqual([]);
      await screen(f, '\r\nsecond', 'second');
      await expect.poll(() => said(f)).toBe(NEW);
      await press(page);
      expect(await opened(f)).toEqual([NEW]);
    });

    test('a link put in place of another is the one said and opened, never the old one', async ({ page }) => {
      const f = await terminal(page, rows);
      await screen(f, row(5, OLD), OLD);
      await rest(page, f, 5, 5);
      await expect.poll(() => said(f)).toBe(OLD);
      await screen(f, row(5, NEW), NEW);
      await expect.poll(() => said(f)).toBe(NEW);
      await press(page);
      expect(await opened(f)).toEqual([NEW]);
    });

    test('the same words with another address behind them open that address', async ({ page }) => {
      const f = await terminal(page, rows);
      const named = (uri: string, more: string) => row(5, `\x1b]8;;${uri}\x07named link\x1b]8;;\x07${more}`);
      await screen(f, named(OLD, ''), 'named link');
      await rest(page, f, 5, 5);
      await expect.poll(() => said(f)).toBe(OLD);
      await screen(f, named(NEW, ' again'), 'named link again');
      await expect.poll(() => said(f)).toBe(NEW);
      await press(page);
      expect(await opened(f)).toEqual([NEW]);
    });

    test('a link replaced while the pointer was on its row, off it: moved along to it, the new one opens', async ({ page }) => {
      const f = await terminal(page, rows);
      await screen(f, row(5, OLD), OLD);
      await rest(page, f, 60, 5);
      await screen(f, row(5, NEW), NEW);
      await rest(page, f, 5, 5, 4);
      await expect.poll(() => said(f)).toBe(NEW);
      await press(page);
      expect(await opened(f)).toEqual([NEW]);
    });

    test('a link over two rows, only the other row rewritten: the address now shown opens', async ({ page }) => {
      const f = await terminal(page, rows);
      const { cols } = await shown(f);
      const long = (host: string) => `https://${host}.test/${'a'.repeat(cols)}`;
      // The cursor waits above, so that only the first of the two rows is drawn again.
      await screen(f, `${HOME}\x1b[5;1H${long('old')}\x1b[3;1H`, 'https://old.test/');
      await rest(page, f, 5, 6);
      await expect.poll(() => said(f)).toBe(long('old'));
      await screen(f, '\x1b[5;9Hnew\x1b[3;1H', 'https://new.test/');
      await press(page);
      expect(await opened(f)).toEqual([long('new')]);
      await expect.poll(() => said(f)).toBe(long('new'));
    });

    test('a link over two rows cut off by an erase that draws only the first: the row left opens nothing', async ({ page }) => {
      const f = await terminal(page, rows);
      const { cols } = await shown(f);
      const long = `https://old.test/${'a'.repeat(cols)}`;
      await screen(f, `\x1b[?1049h${HOME}\x1b[5;1H${long}\x1b[3;1H`, 'https://old.test/');
      await rest(page, f, 5, 6);
      await expect.poll(() => said(f)).toBe(long);
      await screen(f, `\x1b[5;${cols}H\x1b[1J\x1b[5;1Hhttps://new.test/x\x1b[3;1H`, 'https://new.test/x');
      await expect.poll(() => said(f)).toBe(null);
      await press(page);
      expect(await opened(f)).toEqual([]);
    });

    test('a link replaced while the pointer was away over a layer: back on its row, the new one is said and opens', async ({ page }) => {
      const f = await terminal(page, rows);
      await screen(f, row(5, OLD), OLD);
      await rest(page, f, 5, 5);
      await expect.poll(() => said(f)).toBe(OLD);
      const { box, cols } = await shown(f);
      await f.evaluate((b) => {
        const d = document.createElement('div');
        d.style.cssText = `position:fixed;z-index:99999;top:${b.top}px;height:${b.height}px;left:${b.left + b.width / 2}px;width:${b.width / 2}px`;
        document.body.append(d);
      }, box);
      await rest(page, f, cols - 3, 5);
      await expect.poll(() => said(f)).toBe(null);
      await screen(f, row(5, NEW), NEW);
      await rest(page, f, 6, 5);
      await expect.poll(() => said(f)).toBe(NEW);
      await press(page);
      expect(await opened(f)).toEqual([NEW]);
    });

    test('a link taken away is no longer said, and nothing opens', async ({ page }) => {
      const f = await terminal(page, rows);
      await screen(f, row(5, OLD), OLD);
      await rest(page, f, 5, 5);
      await expect.poll(() => said(f)).toBe(OLD);
      await screen(f, row(5, 'plain words are here'), 'plain words');
      await expect.poll(() => said(f)).toBe(null);
      await press(page);
      expect(await opened(f)).toEqual([]);
    });

    test('a link replaced while the button is down on it opens nothing', async ({ page }) => {
      const f = await terminal(page, rows);
      await screen(f, row(5, OLD), OLD);
      await rest(page, f, 5, 5);
      await page.keyboard.down('Control');
      await page.mouse.down();
      await screen(f, row(5, NEW), NEW);
      await page.mouse.up();
      await page.keyboard.up('Control');
      expect(await opened(f)).toEqual([]);
    });

    test('a pointer that has left the terminal is over no link printed where it was', async ({ page, browserName }) => {
      test.skip(browserName === 'chromium', 'Playwright’s Chromium does not tell a frame that the mouse left it');
      const f = await terminal(page, rows);
      await rest(page, f, 5, 5);
      await page.mouse.move(20, 300);
      await screen(f, row(5, NEW), NEW);
      await page.waitForTimeout(300); // wait-ok: that nothing comes
      expect(await said(f)).toBe(null);
    });
  });
}

test('a path printed on the pointer’s row opens its file', async ({ page }) => {
  test.skip(ROWS_ON, 'the rows find no paths');
  const f = await terminal(page, false);
  await hostFile('b.txt', 'two');
  await rest(page, f, 60, 5);
  await print(f, row(5, './b.txt'), './b.txt');
  await rest(page, f, 3, 5, 4);
  await press(page);
  await expect(viewer(f)).toHaveAttribute('data-kind', 'text');
});
