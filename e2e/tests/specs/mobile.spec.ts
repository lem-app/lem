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

// Chromium only: touches are CDP's Input.dispatchTouchEvent. tmux runs with
// its mouse option off, so wheel reports pass through to the pane.

import type { CDPSession, Frame, Page } from '@playwright/test';
import { test, expect } from '../lib/fixtures.ts';
import { createTerminal, machineId, relayOnly, resourceFrame, signIn, tab, typeIn } from '../lib/lem.ts';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 3 });

// Pauses before lifting so the drag ends with no momentum.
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

const rowAt = (f: Frame, y: number) =>
  f.evaluate((y) => {
    const s = document.querySelector('.xterm-screen')?.getBoundingClientRect();
    const rows = [...document.querySelectorAll('.lem-test-rows > div')];
    if (s === undefined || rows.length === 0 || y < s.top || y >= s.bottom) return '';
    return (rows[Math.floor(((y - s.top) * rows.length) / s.height)]?.textContent ?? '').trimEnd();
  }, y);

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

  // [n/m] is tmux's copy-mode indicator: the drag must not enter copy mode.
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

  await page.keyboard.type('echo live-$((40+2))\r');
  await expect(f.locator('.lem-history')).toBeHidden();
  await expect(f.locator('.lem-test-rows')).toContainText('live-42');

  // On the alternate screen the drag is Up keys; sleep's terminal echoes them.
  await typeIn(page, f, 'printf "\\033[?1049hfull-%s\\n" $((3*7)); sleep 6; printf "\\033[?1049l"\r', 'full-21');
  await drag(page, cdp, f, x, y0, y0 + 4 * ch);
  await expect(f.locator('.lem-test-rows')).toContainText('^[[A');
  await expect(f.locator('.lem-test-rows')).not.toContainText(/\[\d+\/\d+\]/);
  await expect(f.locator('.lem-history')).toBeHidden();
  // The echoed Ups then reach the shell's line editor; Ctrl+C clears them.
  await expect(f.locator('.lem-test-rows')).not.toContainText('full-21', { timeout: 15_000 });
  await page.keyboard.press('Control+c');

  // The markers are computed so the typed command line does not match them.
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

// Times, in ms, from the first touchmove to the view showing, and from each
// later touchmove to the view's next scroll.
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
  // The second drag scrolls the already open view.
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

// A measurement: the asserts are sanity bounds only; the numbers go to annotations.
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
    // A scroll step is local to the page, never a round trip.
    expect(r.stepLagMs.median, `${path}: ${JSON.stringify(r)}`).toBeLessThan(50);
    await page.keyboard.type('echo live\r');
    await expect(f.locator('.lem-history')).toBeHidden();
  }
});

// The on-screen keyboard is emulated as Android's Chrome shows one: a shorter
// viewport. insertText types "c" as a phone does, by an input event.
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

  await key('Up').tap();
  await page.keyboard.press('Enter');
  await expect.poll(async () => ((await f.locator('.lem-test-rows').innerText()).match(/^kb-21$/gm) ?? []).length).toBeGreaterThanOrEqual(2);

  // If the sleep were not interrupted, it would hold the next command for a minute.
  await page.keyboard.type('sleep 60\r');
  await page.waitForTimeout(500);
  await key('Control').tap();
  await expect(key('Control')).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.insertText('c');
  await expect(key('Control')).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.type('echo after-$((2+3))\r');
  await expect(f.locator('.lem-test-rows')).toContainText('after-5', { timeout: 10_000 });

  await page.keyboard.type('echo /et');
  await key('Tab').tap();
  await page.keyboard.type('X\r');
  await expect(f.locator('.lem-test-rows')).toContainText('/etc/X');
  expect(await f.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea') === true)).toBe(true);
});
