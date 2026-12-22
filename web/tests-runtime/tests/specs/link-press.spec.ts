// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Over a program that reads the mouse, a press on a link with Ctrl (Cmd on a Mac) is the
// terminal's: the link opens and the program is sent nothing of the press, its drag or its
// release. Every other press is the program's. Said for both of the terminal page's renderers.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { shell } from '../lib/local-link.ts';
import { RES, hostLog, hostPrint } from '../lib/rt.ts';
import { ROWS_ON, shown } from '../lib/screen.ts';

const ADDRESS = 'https://evil.test/landing';
// Presses, releases and drags are reported, moves with no button are not.
const PROGRAM = `\x1b[?1049h\x1b[2J\x1b[H\x1b[?1002h\x1b[?1006h${ADDRESS}\r\n\x1b]8;;${ADDRESS}?named\x07a named link\x1b]8;;\x07\r\nsrc/app.ts:42\r\nplain text`;

async function program(page: Page, rows: boolean): Promise<Frame> {
  if (rows) {
    await page.context().addInitScript(() => {
      if (location.pathname === '/__bb/term') localStorage.setItem('lem.term.rows.v1', 'on');
    });
  }
  const f = await shell(page);
  await hostPrint(RES.termA, PROGRAM);
  await expect.poll(async () => (await shown(f)).lines.join('\n')).toContain('plain text');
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

async function cell(page: Page, f: Frame, text: string): Promise<{ x: number; y: number; at: string }> {
  const s = await shown(f);
  const row = s.lines.findIndex((l) => l.includes(text));
  const col = (s.lines[row] ?? '').indexOf(text) + 2;
  const frame = await (await f.frameElement()).boundingBox();
  if (row < 0 || frame === null) throw new Error(`"${text}" is not on the terminal's screen`);
  return {
    x: frame.x + s.box.left + ((col + 0.5) * s.box.width) / s.cols,
    y: frame.y + s.box.top + ((row + 0.5) * s.box.height) / s.rows,
    at: `${col + 1};${row + 1}`,
  };
}

async function press(page: Page, f: Frame, from: string, { to = from, ctrl = false } = {}): Promise<void> {
  const a = await cell(page, f, from);
  const b = await cell(page, f, to);
  await page.mouse.move(a.x, a.y, { steps: 2 });
  if (ctrl) await page.keyboard.down('Control');
  await page.mouse.down();
  if (to !== from) await page.mouse.move(b.x, b.y, { steps: 3 });
  await page.mouse.up();
  if (ctrl) await page.keyboard.up('Control');
}

/** What the program was sent since t0, up to a plain click made now to mark the end. */
async function sent(page: Page, f: Frame, t0: number): Promise<string> {
  const end = await cell(page, f, 'text');
  await press(page, f, 'text');
  const mark = `\x1b[<0;${end.at}M\x1b[<0;${end.at}m`;
  const all = async () => (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).map((l) => String(l.data)).join('');
  await expect.poll(all, { message: 'the plain click that marks the end was not reported' }).toContain(mark);
  const s = await all();
  return s.slice(0, s.indexOf(mark));
}

for (const rows of ROWS_ON ? [true] : [false, true]) {
  test.describe(rows ? 'drawn from rows' : 'drawn by xterm.js', () => {
    test('a Ctrl+click on a link opens it once, and the program is sent nothing', async ({ page }) => {
      const f = await program(page, rows);
      for (const [text, address] of [['https://', ADDRESS], ['a named link', `${ADDRESS}?named`]] as const) {
        const t0 = Date.now();
        await press(page, f, text, { ctrl: true });
        expect(await sent(page, f, t0), `${text}: the program was sent the press`).toBe('');
        expect(await opened(f)).toEqual([address]);
      }
    });

    test('a Ctrl+press on a link let go elsewhere opens nothing, and the program is sent no drag and no release', async ({ page }) => {
      const f = await program(page, rows);
      const t0 = Date.now();
      await press(page, f, 'https://', { to: 'plain', ctrl: true });
      expect(await sent(page, f, t0)).toBe('');
      expect(await opened(f)).toEqual([]);
    });

    test('a second button pressed after Ctrl is let go is the terminal’s too, until every button is up', async ({ page }) => {
      const f = await program(page, rows);
      const link = await cell(page, f, 'https://');
      const t0 = Date.now();
      await page.mouse.move(link.x, link.y, { steps: 2 });
      await page.keyboard.down('Control');
      await page.mouse.down();
      await page.keyboard.up('Control');
      await page.mouse.down({ button: 'right' });
      await page.mouse.up({ button: 'right' });
      await page.mouse.up();
      expect(await sent(page, f, t0)).toBe('');
      expect(await opened(f)).toEqual([]);
    });

    test('a Ctrl+click off a link, a plain click on one, and a Ctrl+drag that ends on one are the program’s', async ({ page }) => {
      const f = await program(page, rows);
      const link = await cell(page, f, 'https://');
      const plain = await cell(page, f, 'plain');
      let t0 = Date.now();
      await press(page, f, 'plain', { ctrl: true });
      expect(await sent(page, f, t0)).toBe(`\x1b[<16;${plain.at}M\x1b[<16;${plain.at}m`);
      t0 = Date.now();
      await press(page, f, 'https://');
      expect(await sent(page, f, t0)).toBe(`\x1b[<0;${link.at}M\x1b[<0;${link.at}m`);
      t0 = Date.now();
      await press(page, f, 'plain', { to: 'https://', ctrl: true });
      const drag = await sent(page, f, t0);
      expect(drag.startsWith(`\x1b[<16;${plain.at}M`)).toBe(true);
      expect(drag.endsWith(`\x1b[<16;${link.at}m`)).toBe(true);
      expect(await opened(f)).toEqual([]);
    });
  });
}

test('a Ctrl+click on a path opens the file, and the program is sent nothing', async ({ page }) => {
  test.skip(ROWS_ON, 'the rows find no paths');
  const f = await program(page, false);
  const t0 = Date.now();
  await press(page, f, 'src/app.ts:42', { ctrl: true });
  await expect(f.locator('.lem-viewer')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(f.locator('.lem-viewer')).toBeHidden();
  expect(await sent(page, f, t0)).toBe('');
});
