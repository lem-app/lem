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

// A terminal on a phone, through the real engine and its tmux (term.js,
// "Touch scroll" and "History"; ADR-0004 §4.1.3, tags 5 and 6): 80 columns
// reach the shell; a one-finger drag at a shell prompt opens the history
// view (tmux's history, captured by the engine, paged to the frame), with
// the line under the finger staying under it, and typing returns to the
// live screen; over a full-screen program the drag is cursor keys for it
// (tag 5: the engine sends Up to a pane on its alternate screen); over a program in the pane that tracks the mouse, it
// is wheel reports at the cell under the finger, which tmux (mouse option
// off) passes to the pane. Chromium: the touches are CDP's
// Input.dispatchTouchEvent (web/tests-runtime/tests/specs/mobile.spec.ts
// runs the frame's side against fakes on the other engines too).

import type { CDPSession, Frame, Page } from '@playwright/test';
import { test, expect } from '../lib/fixtures.ts';
import { createTerminal, machineId, relayOnly, resourceFrame, signIn, tab, typeIn } from '../lib/lem.ts';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 3 });

/** A one-finger drag in frame coordinates, by CDP, stopping before it lifts (no momentum). */
async function drag(page: Page, cdp: CDPSession, f: Frame, x: number, y0: number, y1: number): Promise<void> {
  const box = await (await f.frameElement()).boundingBox();
  if (box === null) throw new Error('the frame has no box');
  const at = (y: number) => [{ x: box.x + x, y: box.y + y, id: 1 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(y0) });
  const steps = 16;
  for (let i = 1; i <= steps; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(y0 + ((y1 - y0) * i) / steps) });
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(250);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

async function grid(f: Frame) {
  return f.evaluate(() => {
    const s = document.querySelector('.xterm-screen')?.getBoundingClientRect();
    return { left: s?.left ?? 0, top: s?.top ?? 0, width: s?.width ?? 0, height: s?.height ?? 0, rows: document.querySelectorAll('.lem-test-rows > div').length };
  });
}

/** The live screen's row under y (frame coordinates), as text: the row by the screen's box, its text from the terminal hook's mirror (lib/term-hook.ts). */
const rowAt = (f: Frame, y: number) =>
  f.evaluate((y) => {
    const s = document.querySelector('.xterm-screen')?.getBoundingClientRect();
    const rows = [...document.querySelectorAll('.lem-test-rows > div')];
    if (s === undefined || rows.length === 0 || y < s.top || y >= s.bottom) return '';
    return (rows[Math.floor(((y - s.top) * rows.length) / s.height)]?.textContent ?? '').trimEnd();
  }, y);

/** The history view's line under y (frame coordinates), as text. */
const viewLineAt = (f: Frame, x: number, y: number) =>
  f.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('.lem-hl')?.textContent?.trimEnd() ?? '', { x, y });

test('a phone: 80 columns, a drag at the prompt opens the history under the finger and typing comes back, a full-screen program gets cursor keys, a mouse program gets wheel reports where the finger is', async ({ page }) => {
  test.setTimeout(180_000);
  await signIn(page);
  const t = await createTerminal(page, await machineId(page, 'a'));
  const f = await resourceFrame(page, t);
  const cdp = await page.context().newCDPSession(page);

  const mark = `sz${Date.now() % 100000}`;
  await typeIn(page, f, `echo ${mark} $(stty size) ${mark}\r`, new RegExp(`${mark} \\d+ \\d+ ${mark}`));
  const size = new RegExp(`${mark} (\\d+) (\\d+) ${mark}`).exec(await f.locator('.lem-test-rows').innerText());
  const cols = Number(size?.[2]);
  expect(cols, 'columns the shell has on a 390 px phone').toBeGreaterThanOrEqual(80);

  // Shell output, then a drag down at the prompt: the history view, with
  // the line the finger started on under the finger; no copy mode.
  await typeIn(page, f, 'seq 1 400 | sed s/^/n-/\r', 'n-400');
  const g = await grid(f);
  const ch = g.height / g.rows;
  const x = g.width / 2;
  const y0 = g.top + 3.5 * ch;
  const y1 = y0 + 20 * ch;
  const held = await rowAt(f, y0);
  expect(held).toMatch(/^n-\d+$/);
  await drag(page, cdp, f, x, y0, y1);
  await expect(f.locator('.lem-history')).toBeVisible();
  await expect(f.locator('.lem-live')).toBeVisible();
  const under = Number(/^n-(\d+)$/.exec(await viewLineAt(f, x, y1))?.[1]);
  expect(Math.abs(under - Number(held.slice(2))), `the line under the finger (${held} at the start)`).toBeLessThanOrEqual(1);
  await expect(f.locator('.lem-history .lem-hl', { hasText: /^n-1$/ })).toHaveCount(1);
  await expect(f.locator('.lem-test-rows')).not.toContainText(/\[\d+\/\d+\]/);

  // Typing: back to the live screen, and the keys reach the shell.
  await page.keyboard.type('echo live-$((40+2))\r');
  await expect(f.locator('.lem-history')).toBeHidden();
  await expect(f.locator('.lem-test-rows')).toContainText('live-42');

  // A full-screen program (the pane's alternate screen): no history view;
  // the drag is Up keys for the program, as a wheel is (here sleep's
  // terminal echoes them), and no copy mode.
  await typeIn(page, f, 'printf "\\033[?1049hfull-%s\\n" $((3*7)); sleep 6; printf "\\033[?1049l"\r', 'full-21');
  await drag(page, cdp, f, x, y0, y0 + 4 * ch);
  await expect(f.locator('.lem-test-rows')).toContainText('^[[A');
  await expect(f.locator('.lem-test-rows')).not.toContainText(/\[\d+\/\d+\]/);
  await expect(f.locator('.lem-history')).toBeHidden();
  // The program ends by itself and its screen goes; the Ups it was sent
  // then reach the shell's line editor, which Ctrl+C clears.
  await expect(f.locator('.lem-test-rows')).not.toContainText('full-21', { timeout: 15_000 });
  await page.keyboard.press('Control+c');

  // A program in the pane that tracks the mouse (SGR): what it reads, shown
  // as text once it is done.
  // (The markers are computed, so the typed command line does not match them.)
  await typeIn(page, f, 'clear; printf "\\033[?1000h\\033[?1006hgo-%s\\n" $((6*7)); stty raw -echo; timeout 8 cat -v; stty sane; printf "\\033[?1000l\\033[?1006l\\nend-%s\\n" $((5*5))\r', 'go-42');
  const h = await grid(f);
  const cw = h.width / cols;
  const hch = h.height / h.rows;
  await drag(page, cdp, f, h.left + 9.5 * cw, h.top + 4.5 * hch, h.top + 7.9 * hch);
  await expect(f.locator('.lem-test-rows')).toContainText('end-25', { timeout: 15_000 });
  const got = await f.locator('.lem-test-rows').innerText();
  const reports = [...got.matchAll(/\^\[\[<(\d+);(\d+);(\d+)M/g)];
  expect(reports.length, got).toBe(3);
  for (const [, b, col, row] of reports) {
    expect([b, col]).toEqual(['64', '10']);
    expect(Number(row)).toBeGreaterThanOrEqual(5);
    expect(Number(row)).toBeLessThanOrEqual(8);
  }
});

/**
 * The view's feel, measured in the frame: from the drag's first touchmove
 * to the view showing (the open's round trip and the first page), and,
 * once it shows, from each touchmove to the view's next scroll (no network
 * in between: the page is in the frame), in ms.
 */
async function timedOpen(page: Page, cdp: CDPSession, f: Frame, x: number, y0: number, y1: number) {
  await f.evaluate(() => {
    const m = { moves: [] as number[], shown: 0, lag: [] as number[], pending: 0, lines: [] as number[] };
    (window as unknown as { __m: typeof m }).__m = m;
    const hv = document.querySelector('.lem-history') as HTMLElement;
    window.addEventListener('touchmove', () => {
      const now = performance.now();
      m.moves.push(now);
      if (m.shown !== 0 && m.pending === 0) m.pending = now;
    }, { capture: true });
    hv.addEventListener('scroll', () => {
      if (m.pending !== 0) m.lag.push(performance.now() - m.pending);
      m.pending = 0;
    }, { passive: true });
    new MutationObserver(() => {
      if (!hv.hidden && m.shown === 0) m.shown = performance.now();
      m.lines.push(hv.querySelectorAll('.lem-hl').length);
    }).observe(hv, { attributes: true, childList: true, subtree: true });
  });
  await drag(page, cdp, f, x, y0, y1);
  // A second drag on the open view: the page's own scrolling.
  await drag(page, cdp, f, x, y0, y1);
  await page.waitForTimeout(500);
  return f.evaluate(() => {
    const m = (window as unknown as { __m: { moves: number[]; shown: number; lag: number[]; lines: number[] } }).__m;
    const lag = [...m.lag].sort((a, b) => a - b);
    return {
      firstPaintMs: m.shown === 0 ? -1 : Math.round(m.shown - (m.moves[0] ?? 0)),
      stepLagMs: { median: Math.round(lag[Math.floor(lag.length / 2)] ?? -1), max: Math.round(lag.at(-1) ?? -1), steps: lag.length },
      lines: m.lines.at(-1) ?? 0,
    };
  });
}

// Measured, not a gate beyond sanity: what opening the history costs over
// the real engine and tmux, direct and relayed (the numbers go to the
// report's annotations).
test('the history view at the prompt: time to first paint, and scroll steps without the network, direct and relayed', async ({ page }) => {
  test.setTimeout(240_000);
  await signIn(page);
  const t = await createTerminal(page, await machineId(page, 'a'));
  let f = await resourceFrame(page, t);
  const cdp = await page.context().newCDPSession(page);
  for (const path of ['direct', 'relay'] as const) {
    if (path === 'relay') {
      await relayOnly(page, t);
      await expect(tab(page, t)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
      f = await resourceFrame(page, t);
    }
    await typeIn(page, f, `seq 1 3000 | sed s/^/${path}-/\r`, `${path}-3000`);
    const g = await grid(f);
    const ch = g.height / g.rows;
    const r = await timedOpen(page, cdp, f, g.width / 2, g.top + 3.5 * ch, g.top + 23.5 * ch);
    test.info().annotations.push({ type: `history-${path}`, description: JSON.stringify(r) });
    console.log(`history-${path}`, JSON.stringify(r));
    expect(r.firstPaintMs, `${path}: the view never showed`).toBeGreaterThanOrEqual(0);
    expect(r.stepLagMs.steps, `${path}: the open view did not scroll`).toBeGreaterThan(0);
    // A scroll step is the page's: within a frame or two, never a round trip.
    expect(r.stepLagMs.median, `${path}: ${JSON.stringify(r)}`).toBeLessThan(50);
    await page.keyboard.type('echo live\r');
    await expect(f.locator('.lem-history')).toBeHidden();
  }
});

// The key bar (keybar.js) over the real engine and its tmux: with the
// on-screen keyboard up (emulated as Android's Chrome shows one, the page's
// viewport shorter while the terminal has the focus), Up recalls the shell's
// last command, ctrl armed then "c" typed as a phone types it (an input
// event) interrupts a running program, and tab completes.
test('the key bar over tmux: up recalls a command, ctrl then c interrupts a program, tab completes', async ({ page }) => {
  test.setTimeout(180_000);
  await signIn(page);
  const t = await createTerminal(page, await machineId(page, 'a'));
  const f = await resourceFrame(page, t);
  const bar = f.getByRole('toolbar', { name: 'Terminal keys' });
  const key = (name: string) => bar.getByRole('button', { name, exact: true });
  await typeIn(page, f, 'echo kb-$((20+1))\r', 'kb-21');
  await page.setViewportSize({ width: 390, height: 844 - 336 });
  await expect(bar).toBeVisible();
  await expect
    .poll(() =>
      f.evaluate(() => {
        const s = document.querySelector('.xterm-screen')?.getBoundingClientRect();
        const b = document.querySelector('.lem-keybar')?.getBoundingClientRect();
        return s !== undefined && b !== undefined && s.bottom <= b.top + 0.5;
      }),
    )
    .toBe(true);

  // Up: the shell's history, through tmux, as a hardware Up.
  await key('Up').tap();
  await page.keyboard.press('Enter');
  await expect.poll(async () => ((await f.locator('.lem-test-rows').innerText()).match(/^kb-21$/gm) ?? []).length).toBeGreaterThanOrEqual(2);

  // ctrl armed, then c from the system keyboard: SIGINT; the next command
  // runs at once (a sleep left running would hold it for a minute).
  await page.keyboard.type('sleep 60\r');
  await page.waitForTimeout(500);
  await key('Control').tap();
  await expect(key('Control')).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.insertText('c');
  await expect(key('Control')).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.type('echo after-$((2+3))\r');
  await expect(f.locator('.lem-test-rows')).toContainText('after-5', { timeout: 10_000 });

  // Tab: the shell completes (echo /et<tab> -> /etc/).
  await page.keyboard.type('echo /et');
  await key('Tab').tap();
  await page.keyboard.type('X\r');
  await expect(f.locator('.lem-test-rows')).toContainText('/etc/X');
  expect(await f.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea') === true)).toBe(true);
});
