// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Chromium only: touches are CDP's Input.dispatchTouchEvent.

import type { CDPSession, Frame, Page } from '@playwright/test';
import { test, expect } from '../lib/fixtures.ts';
import { createTerminal, machineId, resourceFrame, signIn, typeIn } from '../lib/lem.ts';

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

test('a phone: 80 columns, a drag at the prompt scrolls the terminal\'s own scrollback under the finger and typing comes back, a drag over a full-screen program types nothing', async ({ page }) => {
  test.setTimeout(180_000);
  await signIn(page);
  const t = await createTerminal(page, await machineId(page, 'a'));
  const f = await resourceFrame(page, t);
  const cdp = await page.context().newCDPSession(page);
  const rows = f.locator('.lem-test-rows');

  const mark = `sz${Date.now() % 100000}`;
  await typeIn(page, f, `echo ${mark} $(stty size) ${mark}\r`, new RegExp(`${mark} \\d+ \\d+ ${mark}`));
  const size = new RegExp(`${mark} (\\d+) (\\d+) ${mark}`).exec(await rows.innerText());
  const cols = Number(size?.[2]);
  expect(cols, 'columns the shell has on a 390 px phone').toBeGreaterThanOrEqual(80);

  // The scrollback is the frame's own: the drag asks the machine for nothing and shows no
  // history view over the terminal.
  await typeIn(page, f, 'seq 1 400 | sed s/^/n-/\r', 'n-400');
  const g = await grid(f);
  const ch = g.height / g.rows;
  const x = g.width / 2;
  const y0 = g.top + 3.5 * ch;
  const y1 = y0 + 20 * ch;
  const held = await rowAt(f, y0);
  expect(held).toMatch(/^n-\d+$/);
  await drag(page, cdp, f, x, y0, y1);
  await expect(rows).not.toContainText('n-400');
  await expect(f.locator('.lem-history')).toBeHidden();
  const under = Number(/^n-(\d+)$/.exec(await rowAt(f, y1))?.[1]);
  expect(Math.abs(under - Number(held.slice(2))), `the line under the finger (${held} at the start)`).toBeLessThanOrEqual(2);

  await page.keyboard.type('echo live-$((40+2))\r');
  await expect(rows).toContainText('live-42');
  await expect(rows).toContainText('n-400');

  // On the alternate screen there is no scrollback to show, and the drag is not turned
  // into keys: sleep's terminal would echo them.
  await typeIn(page, f, 'printf "\\033[?1049hfull-%s\\n" $((3*7)); sleep 4; printf "\\033[?1049l"; echo back-$((4*4))\r', 'full-21');
  await drag(page, cdp, f, x, y0, y0 + 4 * ch);
  await expect(rows).toContainText('back-16', { timeout: 15_000 });
  await expect(rows).not.toContainText('^[[A');
  await expect(f.locator('.lem-history')).toBeHidden();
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
