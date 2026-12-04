// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// The terminal on a phone (term.js, "Font size" and "Touch scroll"): the
// font that fits 80 columns, pinch to size it (kept across a reload), and a
// one-finger drag that scrolls what is under it: the program's wheel reports
// while it tracks the mouse, xterm's scrollback in the normal screen, and in
// the alternate screen with no tracking (tmux's, as the engine attaches) a
// scroll for the engine to hand tmux. The fake shell's "mouse", "lines" and
// "alt" commands set those states up.
//
// Touch is driven through CDP's Input.dispatchTouchEvent on Chromium (real
// touch events, routed into the frame by the browser, multi-touch included);
// on the other engines through synthetic touch events in the frame: a
// TouchEvent where the engine has the Touch constructor (Firefox), otherwise
// (Playwright's WebKit has none) a plain Event of the touch type carrying
// the touch lists, which is all term.js reads. The synthetic events run
// term.js's gesture code and xterm's wheel handling on that engine; they say
// nothing about the engine's own touch dispatch, page zoom or long press.

import { expect, test, type CDPSession, type Frame, type Page } from '@playwright/test';
import { D, RES, SECURE, hostLog, open, resourceFrame, setHooks, signIn, type HostLine } from '../lib/rt.ts';

const PHONE = { width: 390, height: 844 };

test.use({
  viewport: PHONE,
  hasTouch: true,
  deviceScaleFactor: 3,
  // Firefox has no isMobile; hasTouch alone gives it touch events.
  isMobile: async ({ browserName }, use) => use(browserName !== 'firefox'),
});

interface Pt {
  x: number;
  y: number;
}

/** Touches in frame coordinates, as real (CDP) or synthetic touch events. */
class Finger {
  private constructor(
    private readonly page: Page,
    private readonly f: Frame,
    private readonly cdp: CDPSession | null,
    private readonly origin: Pt,
  ) {}

  static async on(page: Page, f: Frame, browserName: string): Promise<Finger> {
    const box = await (await f.frameElement()).boundingBox();
    if (box === null) throw new Error('the frame has no box');
    if (browserName === 'chromium') return new Finger(page, f, await page.context().newCDPSession(page), { x: box.x, y: box.y });
    return new Finger(page, f, null, { x: box.x, y: box.y });
  }

  /** One touch event with these points (frame coordinates). */
  async fire(type: 'start' | 'move' | 'end', pts: Pt[]): Promise<void> {
    if (this.cdp !== null) {
      const touchPoints = type === 'end' ? [] : pts.map((p, i) => ({ x: this.origin.x + p.x, y: this.origin.y + p.y, id: i + 1 }));
      const cdpType = ({ start: 'touchStart', move: 'touchMove', end: 'touchEnd' } as const)[type];
      await this.cdp.send('Input.dispatchTouchEvent', { type: cdpType, touchPoints });
      return;
    }
    await this.f.evaluate(
      ({ type, pts }) => {
        const w = window as unknown as { __touchTarget?: Element; __last?: { x: number; y: number }[] };
        const p0 = pts[0] ?? { x: 0, y: 0 };
        if (type === 'start') w.__touchTarget = document.elementFromPoint(p0.x, p0.y) ?? document.body;
        const target = w.__touchTarget ?? document.body;
        let hasTouch = false;
        try {
          hasTouch = new Touch({ identifier: 1, target, clientX: 0, clientY: 0 }) instanceof Touch && typeof TouchEvent === 'function';
        } catch {
          hasTouch = false;
        }
        const mk = (p: { x: number; y: number }, i: number) => {
          const init = { identifier: i + 1, target, clientX: p.x, clientY: p.y, pageX: p.x, pageY: p.y, screenX: p.x, screenY: p.y };
          return hasTouch ? new Touch(init) : init;
        };
        const now = type === 'end' ? [] : pts.map(mk);
        const changed = type === 'end' ? (w.__last ?? []).map(mk) : now;
        w.__last = pts;
        const lists = { touches: now, targetTouches: now, changedTouches: changed };
        if (hasTouch) {
          target.dispatchEvent(new TouchEvent(`touch${type}`, { ...(lists as unknown as TouchEventInit), bubbles: true, cancelable: true }));
          return;
        }
        const e = new Event(`touch${type}`, { bubbles: true, cancelable: true });
        for (const [k, v] of Object.entries(lists)) Object.defineProperty(e, k, { value: v });
        target.dispatchEvent(e);
      },
      { type, pts },
    );
  }

  /** A one-finger drag in steps; pauseMs before lifting (0: a flick, which coasts on). */
  async drag(from: Pt, to: Pt, { steps = 12, stepMs = 16, pauseMs = 250 } = {}): Promise<void> {
    await this.fire('start', [from]);
    for (let i = 1; i <= steps; i++) {
      await this.fire('move', [{ x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps }]);
      if (stepMs > 0) await this.page.waitForTimeout(stepMs);
    }
    if (pauseMs > 0) await this.page.waitForTimeout(pauseMs);
    await this.fire('end', [to]);
  }

  /** Two fingers on a horizontal line through c, from spread a to spread b. */
  async pinch(c: Pt, a: number, b: number, steps = 8): Promise<void> {
    const at = (s: number) => [{ x: c.x - s / 2, y: c.y }, { x: c.x + s / 2, y: c.y }];
    await this.fire('start', [{ x: c.x - a / 2, y: c.y }]);
    await this.fire('start', at(a));
    for (let i = 1; i <= steps; i++) {
      await this.fire('move', at(a + ((b - a) * i) / steps));
      await this.page.waitForTimeout(16);
    }
    await this.fire('end', at(b));
  }
}

/** The grid as the frame lays it out: the screen's box, rows, and the font size. */
async function grid(f: Frame) {
  return f.evaluate(() => {
    const s = document.querySelector('.xterm-screen')?.getBoundingClientRect();
    const rows = document.querySelectorAll('.xterm-rows > div').length;
    const rowsEl = document.querySelector('.xterm-rows');
    const font = rowsEl ? parseFloat(getComputedStyle(rowsEl).fontSize) : 0;
    return { left: s?.left ?? 0, top: s?.top ?? 0, width: s?.width ?? 0, height: s?.height ?? 0, rows, font, vw: innerWidth };
  });
}

const termA = (l: HostLine[], t0: number) => l.filter((x) => x.at >= t0 && x.terminal === RES.termA.id);

/** termA's size as the host last heard it (the SYN's, or a later resize). */
async function hostSize(t0: number): Promise<{ cols: number; rows: number }> {
  const syn = (await hostLog('syn')).filter((l) => l.at >= t0 && l.resource === RES.termA.id && l.type === 'terminal');
  const all = [...syn, ...termA(await hostLog('resize'), t0)].sort((a, b) => a.at - b.at);
  const last = all.at(-1);
  return { cols: Number(last?.cols ?? 0), rows: Number(last?.rows ?? 0) };
}

async function typedSince(t0: number): Promise<string> {
  return termA(await hostLog('stdin'), t0).map((l) => String(l.data)).join('');
}

/** Signs in and opens termA at the phone size; a tap focuses it. */
async function phoneShell(page: Page, browserName: string): Promise<{ f: Frame; finger: Finger; t0: number }> {
  const t0 = Date.now();
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.xterm-rows')).toContainText('$');
  const finger = await Finger.on(page, f, browserName);
  return { f, finger, t0 };
}

/** Types a fake-shell command (focus by a tap, keys by the keyboard). */
async function run(page: Page, f: Frame, cmd: string, expectText: string): Promise<void> {
  await f.locator('.xterm').tap();
  await page.keyboard.type(`${cmd}\r`);
  await expect(f.locator('.xterm-rows')).toContainText(expectText);
}

test('a phone gets 80 columns at a legible size, 14 px once it is wide enough; a tap focuses the terminal', async ({ page, browserName }) => {
  const { f, t0 } = await phoneShell(page, browserName);
  const g = await grid(f);
  const size = await hostSize(t0);
  expect(size.cols, `columns at ${PHONE.width} px (font ${g.font} px)`).toBeGreaterThanOrEqual(80);
  // Above the 7 px floor at this width (a frame of about 380 px fits 80
  // columns at 7.5 to 8 px): the font is measured per size tried, not left
  // at the floor by a stale measurement.
  expect(g.font).toBeGreaterThan(7);
  expect(g.font).toBeLessThan(14);
  expect(size.cols, 'a font smaller than it needs to be').toBeLessThan(92);
  // The page around the terminal is not zoomed or scrolled by any of this.
  expect(await page.evaluate(() => visualViewport?.scale ?? 1)).toBe(1);

  await f.locator('.xterm').tap();
  await expect.poll(() => f.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea') === true)).toBe(true);

  // Wider (a tablet; a phone turned to landscape gets the dashboard's
  // sidebar and list beside the pane, so its terminal is no wider): 80
  // columns fit at 14 px, the default goes back to it, and back again.
  const t1 = Date.now();
  await page.setViewportSize({ width: 1600, height: 1000 });
  await expect.poll(async () => (await grid(f)).font).toBe(14);
  await expect.poll(async () => (await hostSize(t1)).cols).toBeGreaterThanOrEqual(80);
  await page.setViewportSize(PHONE);
  await expect.poll(async () => (await grid(f)).font).toBe(g.font);
  // A keyboard opening changes only the height: the size stays.
  await page.setViewportSize({ width: PHONE.width, height: 500 });
  await page.waitForTimeout(500);
  expect((await grid(f)).font).toBe(g.font);
  await page.setViewportSize(PHONE);
});

test('a pinch sizes the font live, refits on release, and the size comes back after a reload', async ({ page, browserName }) => {
  const { f, finger, t0 } = await phoneShell(page, browserName);
  const before = await grid(f);
  const cols0 = (await hostSize(t0)).cols;
  const c = { x: before.left + before.width / 2, y: before.top + before.height / 2 };
  const t1 = Date.now();
  await finger.pinch(c, 60, 120);
  const after = await grid(f);
  // Twice the spread, twice the size (on the half-pixel grid).
  expect(Math.abs(after.font - before.font * 2)).toBeLessThanOrEqual(0.5);
  await expect.poll(async () => (await hostSize(t1)).cols, { message: 'the refit reached the shell' }).toBeLessThan(cols0 * 0.6);
  expect(await page.evaluate(() => visualViewport?.scale ?? 1), 'the page zoomed').toBe(1);
  expect(JSON.stringify(await typedSince(t1)), 'the pinch typed something').toBe('""');

  await page.reload();
  await open(page, RES.termA);
  const g = await resourceFrame(page, RES.termA);
  await expect.poll(async () => (await grid(g)).font).toBe(after.font);

  // Pinched back in: smaller, and kept as well.
  const back = await Finger.on(page, g, browserName);
  const gg = await grid(g);
  await back.pinch({ x: gg.left + gg.width / 2, y: gg.top + gg.height / 2 }, 160, 40);
  await expect.poll(async () => (await grid(g)).font).toBe(Math.max(6, Math.round(after.font / 4 * 2) / 2));
  await g.evaluate(() => localStorage.removeItem('lem.term.font.v1'));
});

test('a drag over a program that tracks the mouse sends it wheel reports at the cell under the finger, one per row', async ({ page, browserName }) => {
  const { f, finger, t0 } = await phoneShell(page, browserName);
  await run(page, f, 'mouse', 'mouse on');
  const g = await grid(f);
  const { cols, rows } = await hostSize(t0);
  expect(rows).toBe(g.rows);
  const cw = g.width / cols;
  const ch = g.height / rows;
  // Column 10, from the middle of row 5 down 5.5 rows: 5 steps, wheel up
  // (the finger brings older lines into view), SGR as the program asked.
  const x = g.left + 9.5 * cw;
  const y0 = g.top + 4.5 * ch;
  let t = Date.now();
  await finger.drag({ x, y: y0 }, { x, y: y0 + 5.5 * ch });
  await expect.poll(async () => (await typedSince(t)).match(/\x1b\[</g)?.length ?? 0).toBe(5);
  await page.waitForTimeout(300);
  let reports = [...(await typedSince(t)).matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g)];
  expect(reports.length, JSON.stringify(await typedSince(t))).toBe(5);
  let last = 0;
  for (const [, b, col, row, kind] of reports) {
    expect([b, col, kind]).toEqual(['64', '10', 'M']);
    // The cell under the finger as it moved: rows 5 to 10, in order.
    expect(Number(row)).toBeGreaterThanOrEqual(Math.max(5, last));
    expect(Number(row)).toBeLessThanOrEqual(10);
    last = Number(row);
  }
  expect(last).toBeGreaterThanOrEqual(9);

  // Up the other way, at column 30: wheel down.
  t = Date.now();
  const x2 = g.left + 29.5 * cw;
  await finger.drag({ x: x2, y: g.top + 15.5 * ch }, { x: x2, y: g.top + 12 * ch });
  await expect.poll(async () => (await typedSince(t)).match(/\x1b\[</g)?.length ?? 0).toBe(3);
  reports = [...(await typedSince(t)).matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g)];
  expect(reports.map((r) => [r[1], r[2], r[4]])).toEqual([['65', '30', 'M'], ['65', '30', 'M'], ['65', '30', 'M']]);

  // A flick coasts on: more reports than rows travelled.
  t = Date.now();
  await finger.drag({ x, y: g.top + 4.5 * ch }, { x, y: g.top + 12.5 * ch }, { steps: 4, stepMs: 0, pauseMs: 0 });
  await page.waitForTimeout(1500);
  expect((await typedSince(t)).match(/\x1b\[<64;/g)?.length ?? 0, 'no momentum after a flick').toBeGreaterThan(8);

  // Sideways: nothing.
  t = Date.now();
  await finger.drag({ x: g.left + 5 * cw, y: g.top + 6.5 * ch }, { x: g.left + 40 * cw, y: g.top + 7 * ch });
  await page.waitForTimeout(500);
  expect(JSON.stringify(await typedSince(t)), 'a sideways drag reached the program').toBe('""');
});

test('a drag at a shell prompt in the normal screen scrolls xterm\'s scrollback, and types nothing', async ({ page, browserName }) => {
  const { f, finger } = await phoneShell(page, browserName);
  await run(page, f, 'lines', 'line-200');
  const g = await grid(f);
  const ch = g.height / g.rows;
  const x = g.left + g.width / 2;
  const t = Date.now();
  await finger.drag({ x, y: g.top + 2.5 * ch }, { x, y: g.top + 2.5 * ch + 15.5 * ch }, { steps: 20 });
  await expect(f.locator('.xterm-rows')).not.toContainText('line-200');
  await expect(f.locator('.xterm-rows')).toContainText(`line-${200 - g.rows - 10}`);
  await finger.drag({ x, y: g.top + 20.5 * ch }, { x, y: g.top + 2.5 * ch }, { steps: 20 });
  await expect(f.locator('.xterm-rows')).toContainText('line-200');
  expect(JSON.stringify(await typedSince(t)), 'scrolling typed into the shell').toBe('""');
  expect(termA(await hostLog('scroll'), t), 'the normal screen is xterm\'s, not the engine\'s').toEqual([]);
});

// A touch's events go to the node it started on, and xterm replaces a row's
// text on every redraw: from a node out of the document they reach no
// ancestor, so the frame listens on that node too.
test('a drag that starts on text, which the first redraw replaces, scrolls all the way', async ({ page, browserName }) => {
  const { f, finger } = await phoneShell(page, browserName);
  await run(page, f, 'lines', 'line-200');
  const g = await grid(f);
  const ch = g.height / g.rows;
  const third = await f.evaluate(() => document.querySelectorAll('.xterm-rows > div')[2]?.textContent?.trim() ?? '');
  expect(third).toMatch(/^line-\d+$/);
  const from = await cellOf(f, third, 2);
  const t = Date.now();
  await finger.drag(from, { x: from.x, y: from.y + 15.5 * ch }, { steps: 20 });
  await expect(f.locator('.xterm-rows'), 'the drag stopped at the first redraw').toContainText(`line-${200 - g.rows - 10}`);
  expect(JSON.stringify(await typedSince(t)), 'scrolling typed into the shell').toBe('""');
});

test('a drag over a full-screen program in tmux\'s pane (no history: the engine answers alt) asks the engine to scroll (tag 5); typing first returns to the live screen', async ({ page, browserName }) => {
  const { f, finger } = await phoneShell(page, browserName);
  await run(page, f, 'alt', 'alt screen');
  await run(page, f, 'fullscreen', 'full screen');
  const g = await grid(f);
  const ch = g.height / g.rows;
  const x = g.left + g.width / 2;
  let t = Date.now();
  await finger.drag({ x, y: g.top + 3.5 * ch }, { x, y: g.top + 3.5 * ch + 6.5 * ch });
  const lines = async () => termA(await hostLog('scroll'), t).map((l) => Number(l.lines));
  await expect.poll(async () => (await lines()).reduce((a, b) => a + b, 0)).toBe(6);
  expect((await lines()).every((n) => n > 0)).toBe(true);
  // One scroll in flight, summed: never more messages than rows (the 20-row
  // test below measures how many).
  expect((await lines()).length).toBeLessThanOrEqual(6);
  expect(JSON.stringify(await typedSince(t)), 'the drag sent cursor keys or a report').toBe('""');

  // Back down 2: the engine is told -2.
  t = Date.now();
  await finger.drag({ x, y: g.top + 10.5 * ch }, { x, y: g.top + 8 * ch });
  await expect.poll(async () => (await lines()).reduce((a, b) => a + b, 0)).toBe(-2);
  expect((await lines()).every((n) => n < 0)).toBe(true);

  // Typing: a scroll of 0 (tmux leaves copy mode), then the key.
  t = Date.now();
  await page.keyboard.type('x');
  await expect.poll(() => typedSince(t)).toBe('x');
  const zero = termA(await hostLog('scroll'), t);
  const key = termA(await hostLog('stdin'), t);
  expect(zero.map((l) => l.lines)).toEqual([0]);
  expect(zero.length === 1 && key.length > 0 && Number(zero[0]?.at) <= Number(key[0]?.at), 'the scroll of 0 came after the key').toBe(true);
  // Once back, typing sends no more scrolls.
  t = Date.now();
  await page.keyboard.type('y');
  await expect.poll(() => typedSince(t)).toBe('y');
  expect(termA(await hostLog('scroll'), t)).toEqual([]);
});

/** The middle of the character `at` into the last row showing `text`, in frame coordinates. */
async function cellOf(f: Frame, text: string, at = 0): Promise<Pt> {
  const p = await f.evaluate(
    ({ t, at }) => {
      const rows = [...document.querySelectorAll('.xterm-rows > div')];
      for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i];
        const c = (row?.textContent ?? '').indexOf(t);
        if (row === undefined || c < 0) continue;
        // The rendered character itself (a row's text stops at its last
        // non-blank cell, so its length is not the width).
        let n = c + at;
        const walk = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        for (let node = walk.nextNode(); node !== null; node = walk.nextNode()) {
          const len = node.textContent?.length ?? 0;
          if (n < len) {
            const r = document.createRange();
            r.setStart(node, n);
            r.setEnd(node, n + 1);
            const b = r.getBoundingClientRect();
            return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
          }
          n -= len;
        }
      }
      return null;
    },
    { t: text, at },
  );
  if (p === null) throw new Error(`no ${text} on the screen`);
  return p;
}

/** What the frame has written to the clipboard (setData and writeText), from its first script. */
async function spyCopies(page: Page): Promise<void> {
  await page.context().addInitScript(() => {
    const w = window as unknown as { __copies: string[] };
    w.__copies = [];
    const set = DataTransfer.prototype.setData;
    DataTransfer.prototype.setData = function (this: DataTransfer, type: string, data: string) {
      w.__copies.push(data);
      set.call(this, type, data);
    };
    const clip = navigator.clipboard as Clipboard | undefined;
    if (clip !== undefined) {
      const write = clip.writeText.bind(clip);
      clip.writeText = (t: string) => {
        w.__copies.push(t);
        return write(t);
      };
    }
  });
}

const copies = (f: Frame) => f.evaluate(() => (window as unknown as { __copies: string[] }).__copies);

test.describe('touch selection', () => {
  test.beforeEach(async ({ page, browserName, context }) => {
    await spyCopies(page);
    if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: D });
  });

  test('a long press selects the word, moving on extends it, and Copy copies it; nothing types, nothing copies before the tap', async ({ page, browserName }) => {
    const { f, finger } = await phoneShell(page, browserName);
    await run(page, f, 'pick alpha-beta gamma', 'pick alpha-beta gamma');
    const t = Date.now();
    const word = await cellOf(f, 'alpha-beta', 3);
    await finger.fire('start', [word]);
    await page.waitForTimeout(700);
    await finger.fire('end', [word]);
    const bar = f.locator('.lem-selbar');
    await expect(bar).toBeVisible();
    await expect(f.locator('.lem-handle').first()).toBeVisible();
    await expect(f.locator('.xterm-selection div').first(), 'no selection drawn').toBeVisible();
    expect(await copies(f), '[secure] a long press copied without the Copy tap').toEqual([]);
    await bar.getByRole('button', { name: 'Copy' }).click();
    await expect(f.locator('.lem-note')).toHaveText('Copied');
    await expect.poll(() => copies(f)).toEqual(['alpha-beta']);
    await expect(bar).toBeHidden();
    if (browserName === 'chromium') {
      await page.locator('header').click({ position: { x: 300, y: 5 } });
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('alpha-beta');
    }

    // From "pick" on to the end of "gamma", without lifting.
    const from = await cellOf(f, 'pick alpha', 1);
    const to = await cellOf(f, 'gamma', 4);
    await finger.fire('start', [from]);
    await page.waitForTimeout(700);
    for (let i = 1; i <= 6; i++) {
      await finger.fire('move', [{ x: from.x + ((to.x - from.x) * i) / 6, y: from.y }]);
      await page.waitForTimeout(16);
    }
    await finger.fire('end', [to]);
    await bar.getByRole('button', { name: 'Copy' }).click();
    await expect.poll(async () => (await copies(f)).at(-1)).toBe('pick alpha-beta gamma');
    await page.waitForTimeout(300);
    expect(JSON.stringify(await typedSince(t)), 'selecting or copying typed into the shell').toBe('""');
  });

  test('[secure] Copy after the program drew other text into the selected cells copies nothing, and says so', async ({ page, browserName }) => {
    const { f, finger } = await phoneShell(page, browserName);
    await run(page, f, 'redraw', 'pick alpha-beta gamma');
    const word = await cellOf(f, 'alpha-beta', 3);
    await finger.fire('start', [word]);
    await page.waitForTimeout(700);
    await finger.fire('end', [word]);
    const bar = f.locator('.lem-selbar');
    await expect(bar).toBeVisible();
    // The program draws "SECRET-XY" into the selected cells.
    await expect(f.locator('.xterm-rows')).toContainText('pick SECRET-XY gamma');
    await bar.getByRole('button', { name: 'Copy' }).click();
    await page.waitForTimeout(300);
    expect(await copies(f), `${SECURE} Copy wrote text the user did not select`).toEqual([]);
    await expect(f.locator('.lem-note')).toHaveText('The text there changed: select it again');
    await expect(bar).toBeHidden();
  });

  test('a long press on a blank cell selects nothing: it is the browser\'s paste, over xterm\'s input moved under the finger', async ({ page, browserName }) => {
    const { f, finger } = await phoneShell(page, browserName);
    const a = await cellOf(f, '$ ', 0);
    const b = await cellOf(f, '$ ', 1);
    const at = { x: a.x + 20 * (b.x - a.x), y: a.y };
    const t = Date.now();
    await finger.fire('start', [at]);
    await page.waitForTimeout(700);
    // Android's long-press contextmenu, while the finger is still down.
    const menu = await f.evaluate(({ x, y }) => {
      const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 });
      (document.elementFromPoint(x, y) ?? document.body).dispatchEvent(e);
      const ta = document.querySelector('.xterm-helper-textarea');
      const r = ta?.getBoundingClientRect();
      return {
        prevented: e.defaultPrevented,
        focused: ta !== null && document.activeElement === ta,
        under: r !== undefined && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom,
      };
    }, at);
    await finger.fire('end', [at]);
    expect(menu, 'the browser\'s menu over xterm\'s input').toEqual({ prevented: false, focused: true, under: true });
    await expect(f.locator('.lem-selbar')).toBeHidden();
    // Nothing selected: xterm draws no selection (its layer may hold empty
    // boxes from earlier).
    const drawn = await f.evaluate(() =>
      [...document.querySelectorAll('.xterm-selection div')].some((d) => {
        const r = d.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      }),
    );
    expect(drawn, 'a long press on a blank cell selected something').toBe(false);
    // What the menu's Paste does: a paste event there, into the shell.
    // Firefox ignores clipboardData on a synthetic paste (README, Skips).
    if (browserName !== 'firefox') {
      await f.evaluate(() => {
        const dt = new DataTransfer();
        dt.setData('text/plain', 'pasted here');
        document.querySelector('.xterm-helper-textarea')?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      });
      await expect.poll(() => typedSince(t)).toContain('pasted here');
    } else {
      expect(await typedSince(t)).toBe('');
    }
  });

  test('a tap while a selection shows clears it and types nothing; a long press over a program tracking the mouse still selects', async ({ page, browserName }) => {
    const { f, finger } = await phoneShell(page, browserName);
    await run(page, f, 'mouse', 'mouse on');
    const t = Date.now();
    const at = await cellOf(f, 'mouse on', 1);
    await finger.fire('start', [at]);
    await page.waitForTimeout(700);
    await finger.fire('end', [at]);
    await expect(f.locator('.lem-selbar')).toBeVisible();
    const elsewhere = await cellOf(f, '$');
    await finger.fire('start', [{ x: elsewhere.x + 40, y: elsewhere.y }]);
    await finger.fire('end', [{ x: elsewhere.x + 40, y: elsewhere.y }]);
    await expect(f.locator('.lem-selbar')).toBeHidden();
    await expect(f.locator('.lem-handle').first()).toBeHidden();
    await page.waitForTimeout(300);
    expect(JSON.stringify(await typedSince(t)), 'the long press or the tap reached the program').toBe('""');
    expect(await copies(f)).toEqual([]);
  });
});

// Whether a drag at a tmux prompt goes to the engine (term.js, touchScroll):
// an engine that says so in its SYN reply (m_alpha's), whatever its version
// reads; else by the version the dashboard has for it (m_beta's SYN reply is
// empty, as v0.1.3's and the released v0.1.4's are). Only an engine known to
// be older gets the note.
for (const c of [
  { name: 'v0.1.3, which drops tag 5: no scroll, and the note', res: RES.termB, version: 'lem-0.1.3', scrolls: false },
  { name: 'the released v0.1.4, which takes tag 5 without saying so: it scrolls', res: RES.termB, version: 'lem-0.1.4', scrolls: true },
  { name: 'a version that cannot tell (lem-dev): it scrolls', res: RES.termB, version: 'lem-dev', scrolls: true },
  { name: 'none known yet: it scrolls', res: RES.termB, version: null, scrolls: true },
  { name: 'an engine that says so in its SYN reply, whatever its version reads: it scrolls', res: RES.termA, version: 'lem-0.1.3', scrolls: true, fullscreen: true },
]) {
  test(`touch scroll at a tmux prompt, ${c.name}`, async ({ page, browserName }) => {
    await signIn(page);
    if (c.version !== null) {
      await setHooks(page, [`engine:${c.res.machine}:${c.version}`]);
      await page.reload();   // the machine list read again, with the version
    }
    await open(page, c.res);
    const f = await resourceFrame(page, c.res);
    await expect(f.locator('.xterm-rows')).toContainText('$');
    const finger = await Finger.on(page, f, browserName);
    await f.locator('.xterm').tap();
    await page.keyboard.type('alt\r');
    await expect(f.locator('.xterm-rows')).toContainText('alt screen');
    if (c.fullscreen === true) {
      // (m_alpha has the history view too: tag 5 is for a full-screen program.)
      await page.keyboard.type('fullscreen\r');
      await expect(f.locator('.xterm-rows')).toContainText('full screen');
    }
    const g = await grid(f);
    const ch = g.height / g.rows;
    const x = g.left + g.width / 2;
    const t = Date.now();
    await finger.drag({ x, y: g.top + 3.5 * ch }, { x, y: g.top + 12.75 * ch });
    const mine = (ls: HostLine[]) => ls.filter((l) => l.at >= t && l.terminal === c.res.id);
    if (c.scrolls) {
      await expect.poll(async () => mine(await hostLog('scroll')).reduce((a, l) => a + Number(l.lines), 0)).toBe(9);
      await expect(f.locator('.lem-note')).toBeHidden();
    } else {
      await expect(f.locator('.lem-note')).toContainText('needs Lem Engine v0.1.4 or newer: run the Lem installer again');
      await page.waitForTimeout(300);
      expect(mine(await hostLog('scroll'))).toEqual([]);
    }
    expect(JSON.stringify(mine(await hostLog('stdin')).map((l) => l.data).join('')), 'the drag typed something').toBe('""');
  });
}

// Measured: how a drag reaches the engine. One scroll in flight; the next
// goes when the engine's output answers (the fake host answers each at
// once, as tmux's redraw would, only sooner), summed.
test('a 20-row drag in tmux\'s screen over a full-screen program: the first scroll leaves once the engine says alt, the rest summed one round trip apart, 20 lines in all', async ({ page, browserName }) => {
  const { f, finger } = await phoneShell(page, browserName);
  await run(page, f, 'alt', 'alt screen');
  await run(page, f, 'fullscreen', 'full screen');
  const g = await grid(f);
  const ch = g.height / g.rows;
  const x = g.left + g.width / 2;
  const t = Date.now();
  await finger.drag({ x, y: g.top + 3.5 * ch }, { x, y: g.top + 3.5 * ch + 20.5 * ch }, { steps: 20 });
  const sent = async () => termA(await hostLog('scroll'), t);
  await expect.poll(async () => (await sent()).reduce((a, l) => a + Number(l.lines), 0)).toBe(20);
  const s = await sent();
  test.info().annotations.push({ type: 'scroll-messages', description: JSON.stringify({ browserName, messages: s.length, firstAfterMs: Number(s[0]?.at) - t, lines: s.map((l) => l.lines) }) });
  expect(s.length).toBeLessThanOrEqual(20);
  expect(s.every((l) => Number(l.lines) > 0)).toBe(true);
});

// However fast the engine answers, at most one scroll an animation frame
// (each is a tmux call on the engine): a drag whose touches come every 2 ms,
// dispatched in the frame itself (a 240 Hz touch screen, and faster than
// Playwright can send them one by one), on every engine.
test('a fast drag against an engine that answers at once: at most one scroll an animation frame', async ({ page, browserName }) => {
  const { f } = await phoneShell(page, browserName);
  await run(page, f, 'alt', 'alt screen');
  await run(page, f, 'fullscreen', 'full screen');
  const g = await grid(f);
  const ch = g.height / g.rows;
  const x = g.left + g.width / 2;
  const rows = Math.min(30, g.rows - 6);
  const fps = await f.evaluate(
    () =>
      new Promise<number>((resolve) => {
        const t0 = performance.now();
        let n = 0;
        const tick = () => (++n === 30 ? resolve((30 * 1000) / (performance.now() - t0)) : requestAnimationFrame(tick));
        requestAnimationFrame(tick);
      }),
  );
  const t = Date.now();
  await f.evaluate(
    async ({ x, y0, ch, rows }) => {
      const target = document.elementFromPoint(x, y0) ?? document.body;
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const fire = (type: string, y: number | null) => {
        const touch = (yy: number) => new Touch({ identifier: 1, target, clientX: x, clientY: yy });
        let e: Event;
        try {
          const list = y === null ? [] : [touch(y)];
          e = new TouchEvent(type, { touches: list, targetTouches: list, changedTouches: [touch(y ?? y0)], bubbles: true, cancelable: true });
        } catch {
          // WebKit in Playwright has no Touch constructor: the lists as plain objects.
          const plain = y === null ? [] : [{ identifier: 1, target, clientX: x, clientY: y }];
          e = new Event(type, { bubbles: true, cancelable: true });
          for (const [k, v] of Object.entries({ touches: plain, targetTouches: plain, changedTouches: plain }))
            Object.defineProperty(e, k, { value: v });
        }
        target.dispatchEvent(e);
      };
      fire('touchstart', y0);
      for (let i = 1; i <= rows; i++) {
        fire('touchmove', y0 + (i + 0.25) * ch);
        await sleep(2);
      }
      await sleep(250);
      fire('touchend', null);
    },
    { x, y0: g.top + 2.5 * ch, ch, rows },
  );
  const sent = async () => termA(await hostLog('scroll'), t);
  await expect.poll(async () => (await sent()).reduce((a, l) => a + Number(l.lines), 0)).toBe(rows);
  const s = await sent();
  const span = Number(s.at(-1)?.at) - Number(s[0]?.at);
  const perSecond = s.length > 1 ? ((s.length - 1) * 1000) / Math.max(span, 1) : 0;
  test.info().annotations.push({
    type: 'fast-drag',
    description: JSON.stringify({ browserName, rows, messages: s.length, spanMs: span, perSecond: Math.round(perSecond), fps: Math.round(fps) }),
  });
  // One a frame, with a frame's slack for timer jitter between the page and the host's clock.
  expect(s.length - 1, `${s.length} scrolls in ${span} ms at ${Math.round(fps)} frames a second`).toBeLessThanOrEqual(Math.ceil((span * fps) / 1000) + 1);
});

// Not a test: before and after images for review (RT_SCREENS=1), into
// out/playwright/screens/ as screens.spec.ts does.
// The history view (tag 6) on a phone: a drag at tmux's shell prompt opens
// it with the text under the finger where the finger is, and the view then
// scrolls in the page. The desktop's side, rendering and the [secure]
// checks are in history.spec.ts.

/** Records, in the frame, when a touch started and when the view showed (performance.now()). */
async function watchView(f: Frame): Promise<void> {
  await f.evaluate(() => {
    const w = window as unknown as { __hv: { touch: number; shown: number; frames: number } };
    w.__hv = { touch: 0, shown: 0, frames: 0 };
    document.addEventListener('touchstart', () => {
      if (w.__hv.touch === 0) w.__hv.touch = performance.now();
    }, { capture: true });
    const hv = document.querySelector('.lem-history') as HTMLElement;
    new MutationObserver(() => {
      if (!hv.hidden && w.__hv.shown === 0) w.__hv.shown = performance.now();
    }).observe(hv, { attributes: true, attributeFilter: ['hidden'] });
    const tick = () => {
      if (w.__hv.shown !== 0) return;
      if (w.__hv.touch !== 0) w.__hv.frames++;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

/** The y (frame) of the middle of the view's line with this text, or null. */
const viewLineY = (f: Frame, text: string) =>
  f.evaluate((t) => {
    const l = [...document.querySelectorAll('.lem-history .lem-hl')].reverse().find((e) => e.textContent === t);
    if (l === undefined) return null;
    const r = l.getBoundingClientRect();
    return r.top + r.height / 2;
  }, text);

test('a drag at tmux\'s shell prompt opens the history view with the text under the finger staying under it; no keys, no tag 5', async ({ page, browserName }) => {
  const { f, finger } = await phoneShell(page, browserName);
  await run(page, f, 'alt', 'alt screen');
  const g = await grid(f);
  const ch = g.height / g.rows;
  await watchView(f);
  const from = await cellOf(f, 'alt screen', 2);
  const to = { x: from.x, y: Math.min(from.y + 6 * ch, g.top + g.height - ch) };
  const t = Date.now();
  await finger.drag(from, to);
  await expect(f.locator('.lem-history')).toBeVisible();
  await expect(f.locator('.lem-live')).toBeVisible();
  // Under the finger: the line the drag started on, within a row.
  const y = await viewLineY(f, 'alt screen');
  expect(y, 'the line the finger held is not in the view').not.toBeNull();
  expect(Math.abs(Number(y) - to.y), 'the text under the finger moved (px)').toBeLessThan(ch);
  const m = await f.evaluate(() => (window as unknown as { __hv: { touch: number; shown: number; frames: number } }).__hv);
  test.info().annotations.push({ type: 'history-first-paint', description: JSON.stringify({ browserName, msFromTouch: Math.round(m.shown - m.touch), frames: m.frames, dragMs: 12 * 16 }) });
  expect(termA(await hostLog('scroll'), t), 'tag 5 was sent').toEqual([]);
  expect(JSON.stringify(await typedSince(t)), 'the drag typed into the shell').toBe('""');
  const opens = termA(await hostLog('history'), t).filter((l) => l.op === 1);
  expect(opens.length).toBe(1);
  if (process.env.RT_SCREENS === '1' && browserName === 'chromium') await page.screenshot({ path: './results/screens/history-mobile.png' });

  // At the bottom, a pull up past it by a finger's 72 px goes live.
  await f.evaluate(() => {
    (document.querySelector('.lem-history') as HTMLElement).scrollTop = 0;
  });
  await finger.drag({ x: from.x, y: g.top + g.height - 2 * ch }, { x: from.x, y: g.top + g.height - 2 * ch - 120 }, { pauseMs: 50 });
  await expect(f.locator('.lem-history')).toBeHidden();
  await expect(f.locator('.lem-live')).toBeHidden();
  await expect.poll(async () => termA(await hostLog('history'), t).filter((l) => l.op === 3).length).toBe(1);
  expect(termA(await hostLog('scroll'), t), 'tag 5 was sent').toEqual([]);
});

test('a flick at tmux\'s shell prompt coasts on in the history view, and typing goes live with the key', async ({ page, browserName }) => {
  const { f, finger } = await phoneShell(page, browserName);
  await run(page, f, 'alt', 'alt screen');
  const g = await grid(f);
  const ch = g.height / g.rows;
  const x = g.left + g.width / 2;
  const t = Date.now();
  await finger.drag({ x, y: g.top + 3 * ch }, { x, y: g.top + 9 * ch }, { steps: 4, stepMs: 0, pauseMs: 0 });
  await expect(f.locator('.lem-history')).toBeVisible();
  // How far back the view is (sign-free: its lines' bottom below its own).
  const back = () => f.evaluate(() => {
    const hv = document.querySelector('.lem-history') as HTMLElement;
    return (hv.firstElementChild as HTMLElement).getBoundingClientRect().bottom - hv.getBoundingClientRect().bottom;
  });
  await expect.poll(back, { message: 'the flick did not coast past the finger' }).toBeGreaterThan(6 * ch * 1.5);
  await page.waitForTimeout(1500);
  const a = await back();
  await page.waitForTimeout(300);
  expect(Math.abs((await back()) - a), 'still moving 1.5 s after the flick').toBeLessThan(1);
  expect(termA(await hostLog('scroll'), t)).toEqual([]);
  // Pages for what the flick covered, not one a step.
  expect(termA(await hostLog('history'), t).length, 'history requests for one flick').toBeLessThanOrEqual(3);
  await page.keyboard.type('x');
  await expect(f.locator('.lem-history')).toBeHidden();
  await expect.poll(() => typedSince(t)).toBe('x');
});

test('screens: the terminal on a phone, at 14 px and at the default', async ({ page, browserName }) => {
  test.skip(process.env.RT_SCREENS !== '1' || browserName !== 'chromium', 'screenshots only: RT_SCREENS=1, Chromium');
  const { f } = await phoneShell(page, browserName);
  await run(page, f, 'ruler', 'ruler done');
  await page.screenshot({ path: './results/screens/mobile-terminal-default.png' });
  await f.evaluate(() => localStorage.setItem('lem.term.font.v1', '14'));
  await page.reload();
  await open(page, RES.termA);
  const g = await resourceFrame(page, RES.termA);
  await run(page, g, 'ruler', 'ruler done');
  await page.screenshot({ path: './results/screens/mobile-terminal-14px.png' });
  await g.evaluate(() => localStorage.removeItem('lem.term.font.v1'));
});
