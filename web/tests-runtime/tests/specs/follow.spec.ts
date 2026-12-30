// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// One terminal typed in from a desktop and a phone (fakehost/follow.go): the terminal is the size
// of the window in use, and the other draws it at that size, whole, with nothing of its own grid
// left, until it is typed in and takes its own size back.

import type { Browser, Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { HOST_API, RES, activateFrame, hostLog, open, reconnect, resourceFrame, signIn } from '../lib/rt.ts';
import { Finger, grid as touchGrid } from '../lib/touch.ts';
import { clickText, hookContext, type Renderer } from '../lib/term-hook.ts';

const T = RES.termA;
/** Wide enough that the phone draws its terminal scaled, past the least font. */
const DESKTOP = { width: 1920, height: 1080 };
/** A phone in use: its keyboard up (guest-phone.spec.ts). */
const PHONE = { width: 390, height: 544 };
/** term.js FONT.desktop: the desktop's font at its own size. */
const FONT = 14;
/** term.js FONT_KEY: a font chosen with a pinch. */
const FONT_KEY = 'lem.term.font.v1';
/** Failures here do not stop the test: the screenshot after them is still taken. */
const soft = expect.configure({ soft: true });

async function host(q: string): Promise<void> {
  const r = await fetch(`${HOST_API}/follow?${q}`);
  expect(r.status, `/follow?${q}`).toBe(200);
}

test.beforeEach(async () => {
  await host('do=on');
});
test.afterEach(async () => {
  await host('do=off');
});

/** What the program draws at a size: fakehost/follow.go's followScreen. */
function screen(cols: number, rows: number): string[] {
  const out: string[] = [];
  for (let r = 1; r <= rows; r++) {
    const edge = r === 1 || r === rows;
    let line = edge ? `+${'-'.repeat(cols - 2)}+` : `|${' '.repeat(cols - 2)}|`;
    if (r === 2 && cols > 20) {
      const said = `screen ${cols}x${rows}`;
      line = line.slice(0, 2) + said + line.slice(2 + said.length);
    }
    out.push(line);
  }
  return out;
}

interface Grid {
  cols: number;
  rows: number;
  font: number;
  lines: string[];
  /** The grid's top left is the frame's. */
  corner: boolean;
  /** The grid is wholly inside the frame. */
  inside: boolean;
  /** The frame shows a pattern where the grid is not. */
  hatched: boolean;
  /** The grid is drawn scaled down. */
  scaled: boolean;
}

/** Every cell of the screen, as xterm holds it: a line keeps cells past a narrowed screen, out of sight. */
function grid(f: Frame): Promise<Grid> {
  return f.evaluate(() => {
    const t = (window as unknown as {
      __lemT: { term: { cols: number; rows: number; options: { fontSize: number }; buffer: { active: { viewportY: number; getLine(i: number): { translateToString(trim: boolean, from: number, to: number): string } | undefined } } } };
    }).__lemT.term;
    const b = t.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < t.rows; i++) lines.push(b.getLine(b.viewportY + i)?.translateToString(false, 0, t.cols) ?? '');
    const s = document.querySelector('.xterm-screen')?.getBoundingClientRect();
    const p = document.getElementById('terminal')?.getBoundingClientRect();
    const ok = s !== undefined && p !== undefined && s.width > 0;
    return {
      cols: t.cols, rows: t.rows, font: t.options.fontSize, lines,
      corner: ok && Math.abs(s.left - p.left) <= 1 && Math.abs(s.top - p.top) <= 1,
      inside: ok && s.left >= p.left - 0.5 && s.right <= p.right + 0.5 && s.top >= p.top - 0.5 && s.bottom <= p.bottom + 0.5,
      hatched: [getComputedStyle(document.getElementById('terminal') as Element), getComputedStyle(document.getElementById('stage') as Element, '::before')]
        .some((c) => c.backgroundImage.includes('gradient')),
      scaled: (document.querySelector('.xterm') as HTMLElement | null)?.style.transform.includes('scale') ?? false,
    };
  });
}

/** The window alone, at its own size, showing the program whole: its size. */
async function ownSize(f: Frame): Promise<{ cols: number; rows: number }> {
  let size = { cols: 0, rows: 0 };
  await expect.poll(async () => {
    const g = await grid(f);
    size = { cols: g.cols, rows: g.rows };
    return g.lines.join('\n') === screen(g.cols, g.rows).join('\n');
  }, { message: 'the window alone shows the program at its own size' }).toBe(true);
  return size;
}

async function phoneOf(browser: Browser, browserName: string, renderer: Renderer): Promise<Page> {
  const ctx = await browser.newContext({
    viewport: PHONE, hasTouch: true, deviceScaleFactor: 3, isMobile: browserName !== 'firefox', ignoreHTTPSErrors: true,
  });
  await hookContext(ctx, renderer);
  return ctx.newPage();
}

async function shot(page: Page, name: string): Promise<void> {
  await page.waitForTimeout(300);
  await page.screenshot({ path: `./results/screens/follow/${name}.png` });
}

test('two windows typing in one terminal: the one not in use draws the terminal at its size, whole, until it is typed in', async ({ page, browser, browserName, termRenderer }) => {
  test.fixme(browserName === 'firefox', 'Firefox: a second connection in one origin gathers no candidates in this harness (web/tests-runtime/README.md, Skips)');
  const t0 = Date.now();
  await page.setViewportSize(DESKTOP);
  await signIn(page);
  await open(page, T);
  const desk = await resourceFrame(page, T);
  const d = await ownSize(desk);

  const tPhone = Date.now();
  const phone = await phoneOf(browser, browserName, termRenderer);
  try {
    await signIn(phone);
    await open(phone, T);
    const pf = await resourceFrame(phone, T);
    const p = await ownSize(pf);
    // Smaller every way: the desktop keeps its own font for it.
    expect(p.cols < d.cols && p.rows < d.rows, `the phone's size ${p.cols}x${p.rows} is not inside the desktop's ${d.cols}x${d.rows}`).toBe(true);
    await expect(desk.locator('.lem-test-rows')).toContainText(`screen ${p.cols}x${p.rows}`);
    await expect(desk.locator('.lem-edges'), 'the edges of the grid cover the pattern').toBeHidden();
    await shot(page, 'desktop-following-phone');
    // The desktop draws the phone's terminal at its own font, in its top left corner, and the
    // rest of the window is no part of the grid.
    await soft.poll(() => grid(desk), { message: 'the desktop draws the phone-sized terminal whole, and nothing else' }).toEqual({
      cols: p.cols, rows: p.rows, font: FONT, lines: screen(p.cols, p.rows), corner: true, inside: true, hatched: true, scaled: false,
    });

    // Typed in, the desktop takes its own size back and is drawn afresh; the phone now draws
    // the desktop's terminal, made to fit.
    await activateFrame(page, desk);
    await page.keyboard.press('x');
    await expect(pf.locator('.lem-test-rows')).toContainText(`screen ${d.cols}x${d.rows}`);
    await shot(phone, 'phone-following-desktop');
    await expect.poll(() => grid(desk), { message: 'typed in, the desktop is at its own size again' }).toEqual({
      cols: d.cols, rows: d.rows, font: FONT, lines: screen(d.cols, d.rows), corner: true, inside: true, hatched: false, scaled: false,
    });
    await soft.poll(async () => {
      const g = await grid(pf);
      return { cols: g.cols, rows: g.rows, lines: g.lines, corner: g.corner, inside: g.inside, hatched: g.hatched, scaled: g.scaled };
    }, { message: 'the phone draws the desktop-sized terminal whole, inside its window, scaled' }).toEqual({
      cols: d.cols, rows: d.rows, lines: screen(d.cols, d.rows), corner: true, inside: true, hatched: true, scaled: true,
    });
    // A point on the scaled grid is the cell drawn there: a double click on a word selects it.
    await activateFrame(phone, pf);
    await clickText(pf, 'screen', { clicks: 2 });
    await soft.poll(() => pf.evaluate(() => (window as unknown as { __lemT: { term: { getSelection(): string } } }).__lemT.term.getSelection()),
      { message: 'a double click on the scaled grid selects the word under it' }).toBe('screen');

    // A pinch on the phone while it draws the desktop's terminal leaves the phone its own font:
    // the font it draws at is the layout's.
    const finger = await Finger.on(phone, pf, browserName);
    const g = await touchGrid(pf);
    await finger.pinch({ x: g.left + g.width / 2, y: g.top + g.height / 2 }, 80, 200);
    await phone.waitForTimeout(500);
    expect(await pf.evaluate((k) => localStorage.getItem(k), FONT_KEY), 'a pinch while following chose a font').toBeNull();

    // Typed in, the phone takes its size back; the desktop follows it, hidden, and connects again:
    // its new stream asks for the desktop's own size, not the phone's it drew at.
    await phone.keyboard.press('y');
    await expect(desk.locator('.lem-test-rows')).toContainText(`screen ${p.cols}x${p.rows}`);
    await desk.evaluate(() => { (document.getElementById('terminal') as HTMLElement).style.display = 'none'; });
    const tAgain = Date.now();
    await reconnect(page, T);
    await expect.poll(async () => (await hostLog('syn')).filter((l) => l.at >= tAgain && l.resource === T.id && l.mode === 'control').map((l) => [l.cols, l.rows]),
      { message: 'the hidden desktop\'s new stream asks for its own size' }).toEqual([[d.cols, d.rows]]);
    await desk.evaluate(() => { (document.getElementById('terminal') as HTMLElement).style.display = ''; });

    // Every window asked to follow, every time, and none asked for a size it drew at.
    const syns = (await hostLog('syn')).filter((l) => l.at >= t0 && l.resource === T.id && l.mode === 'control');
    expect(syns.length, 'the SYNs').toBeGreaterThanOrEqual(3);
    expect(syns.filter((l) => l.follow !== true), 'a window did not ask to follow').toEqual([]);
    const deskCids = new Set(syns.filter((l) => l.at < tPhone || l.at >= tAgain).map((l) => l.cid));
    const asked = (await hostLog('resize')).filter((l) => l.at >= tPhone && l.terminal === T.id).map((l) => ({ desk: deskCids.has(l.cid), cols: l.cols, rows: l.rows }));
    expect(asked.filter((l) => (l.desk && l.cols === p.cols && l.rows === p.rows) || (!l.desk && (l.cols !== p.cols || l.rows !== p.rows))),
      'a window asked for the size it followed, or the phone for one not its own').toEqual([]);
  } finally {
    await phone.context().close();
  }
});
