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
// "Touch scroll"; ADR-0004 §4.1.3, tag 5): 80 columns reach the shell; a
// one-finger drag at a shell prompt scrolls tmux's history (copy mode), and
// typing returns to the live screen; over a program in the pane that tracks
// the mouse, the drag is wheel reports at the cell under the finger, which
// tmux (mouse option off) passes to the pane. Chromium: the touches are
// CDP's Input.dispatchTouchEvent (web/tests-runtime/tests/specs/mobile.spec.ts
// runs the frame's side against fakes on the other engines too).

import type { CDPSession, Frame, Page } from '@playwright/test';
import { test, expect } from '../lib/fixtures.ts';
import { createTerminal, machineId, resourceFrame, signIn, typeIn } from '../lib/lem.ts';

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
    return { left: s?.left ?? 0, top: s?.top ?? 0, width: s?.width ?? 0, height: s?.height ?? 0, rows: document.querySelectorAll('.xterm-rows > div').length };
  });
}

test('a phone: 80 columns, a drag scrolls tmux\'s history and typing comes back, a mouse program gets wheel reports where the finger is', async ({ page }) => {
  test.setTimeout(180_000);
  await signIn(page);
  const t = await createTerminal(page, await machineId(page, 'a'));
  const f = await resourceFrame(page, t);
  const cdp = await page.context().newCDPSession(page);

  const mark = `sz${Date.now() % 100000}`;
  await typeIn(page, f, `echo ${mark} $(stty size) ${mark}\r`, new RegExp(`${mark} \\d+ \\d+ ${mark}`));
  const size = new RegExp(`${mark} (\\d+) (\\d+) ${mark}`).exec(await f.locator('.xterm-rows').innerText());
  const cols = Number(size?.[2]);
  expect(cols, 'columns the shell has on a 390 px phone').toBeGreaterThanOrEqual(80);

  // Shell output, then a drag down at the prompt: tmux's copy mode, its
  // position shown top right as [lines back/history].
  await typeIn(page, f, 'seq 1 400 | sed s/^/n-/\r', 'n-400');
  const g = await grid(f);
  const ch = g.height / g.rows;
  const x = g.width / 2;
  await drag(page, cdp, f, x, g.top + 3.5 * ch, g.top + 3.5 * ch + 20.5 * ch);
  await expect(f.locator('.xterm-rows')).toContainText(/\[\d+\/\d+\]/);
  const back = Number(/\[(\d+)\/\d+\]/.exec(await f.locator('.xterm-rows').innerText())?.[1]);
  expect(back, 'lines scrolled back for 20 rows of travel').toBeGreaterThanOrEqual(18);
  expect(back).toBeLessThanOrEqual(21);
  await expect(f.locator('.xterm-rows')).not.toContainText('n-400');

  // Typing: back to the live screen, and the keys reach the shell.
  await page.keyboard.type('echo live-$((40+2))\r');
  await expect(f.locator('.xterm-rows')).toContainText('live-42');
  await expect(f.locator('.xterm-rows')).not.toContainText(/\[\d+\/\d+\]/);

  // A program in the pane that tracks the mouse (SGR): what it reads, shown
  // as text once it is done.
  // (The markers are computed, so the typed command line does not match them.)
  await typeIn(page, f, 'clear; printf "\\033[?1000h\\033[?1006hgo-%s\\n" $((6*7)); stty raw -echo; timeout 8 cat -v; stty sane; printf "\\033[?1000l\\033[?1006l\\nend-%s\\n" $((5*5))\r', 'go-42');
  const h = await grid(f);
  const cw = h.width / cols;
  const hch = h.height / h.rows;
  await drag(page, cdp, f, h.left + 9.5 * cw, h.top + 4.5 * hch, h.top + 7.9 * hch);
  await expect(f.locator('.xterm-rows')).toContainText('end-25', { timeout: 15_000 });
  const got = await f.locator('.xterm-rows').innerText();
  const reports = [...got.matchAll(/\^\[\[<(\d+);(\d+);(\d+)M/g)];
  expect(reports.length, got).toBe(3);
  for (const [, b, col, row] of reports) {
    expect([b, col]).toEqual(['64', '10']);
    expect(Number(row)).toBeGreaterThanOrEqual(5);
    expect(Number(row)).toBeLessThanOrEqual(8);
  }
});
