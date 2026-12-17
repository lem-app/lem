// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The wheel over a terminal without the keys scrolls it, as far as it would with them, and the
// keys stay where they are.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { GRID, ROWS_ON } from '../lib/screen.ts';
import { HOST_API, RES, activateFrame, hostLog, hostPrint, open, resourceFrame, signIn, splitOpen } from '../lib/rt.ts';

test.skip(ROWS_ON, 'the scrollback read here is xterm.js\'s');

const TYPED = RES.termB;
const OVER = RES.termA;

const snapshots = async (on: boolean) => {
  expect((await fetch(`${HOST_API}/snapshot?do=${on ? 'on' : 'off'}`)).status).toBe(200);
};
test.beforeEach(() => snapshots(true));
test.afterEach(() => snapshots(false));

/** Rows up from the bottom. */
const up = (f: Frame) =>
  f.evaluate(() => {
    const b = (window as unknown as { __lemT: { term: { buffer: { active: { viewportY: number; baseY: number } } } } }).__lemT.term.buffer.active;
    return b.baseY - b.viewportY;
  });

async function over(page: Page, f: Frame): Promise<void> {
  const s = await f.locator(GRID).boundingBox();
  if (s === null) throw new Error('no grid');
  await page.mouse.move(s.x + s.width / 2, s.y + s.height / 2);
}

async function panes(page: Page): Promise<{ typed: Frame; scrolled: Frame }> {
  await signIn(page);
  await open(page, TYPED);
  await splitOpen(page, TYPED, OVER);
  const typed = await resourceFrame(page, TYPED);
  const scrolled = await resourceFrame(page, OVER);
  await hostPrint(OVER, Array.from({ length: 400 }, (_, i) => `line ${i}\r\n`).join(''));
  await expect(scrolled.locator('.lem-test-rows')).toContainText('line 399');
  await activateFrame(page, typed);
  await expect(page.getByTestId(`cover-${OVER.id}`)).toHaveCount(1);
  return { typed, scrolled };
}

const typedInto = async (r: { id: string }, t0: number) => (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === r.id);

test('the wheel over a terminal without the keys scrolls it as far as with them; typing stays where it was', async ({ page }) => {
  const { scrolled } = await panes(page);
  const t0 = Date.now();
  await over(page, scrolled);
  for (let i = 0; i < 5; i++) await page.mouse.wheel(0, -100);
  await expect.poll(() => up(scrolled), { message: 'it did not scroll' }).toBeGreaterThan(0);
  await page.waitForTimeout(300);
  const without = await up(scrolled);
  await page.keyboard.type('k');
  await expect.poll(async () => (await typedInto(TYPED, t0)).length, { message: 'the key did not reach the terminal that had them' }).toBeGreaterThan(0);
  expect(await typedInto(OVER, t0), 'the wheel or the key reached the other shell').toEqual([]);
  await expect(page.getByTestId(`cover-${OVER.id}`)).toHaveCount(1);

  for (let i = 0; i < 60; i++) await page.mouse.wheel(0, 100);
  await expect.poll(() => up(scrolled), { message: 'it did not scroll back down' }).toBe(0);
  await activateFrame(page, scrolled);
  await over(page, scrolled);
  for (let i = 0; i < 5; i++) await page.mouse.wheel(0, -100);
  await page.waitForTimeout(300);
  expect(await up(scrolled), 'as far with the keys as without').toBe(without);
});

test('a program that takes the mouse is told of the wheel in a pane without the keys, at the cell under it', async ({ page }) => {
  const { scrolled } = await panes(page);
  await hostPrint(OVER, '\x1b[?1049h\x1b[?1000h\x1b[?1006hfull screen');
  await expect(scrolled.locator('.lem-test-rows')).toContainText('full screen');
  const t0 = Date.now();
  await over(page, scrolled);
  await page.mouse.wheel(0, 100);
  await expect
    .poll(async () => JSON.stringify(await typedInto(OVER, t0)), { message: 'no wheel report' })
    .toMatch(/\[<65;\d+;\d+M/);
  expect(await typedInto(TYPED, t0)).toEqual([]);
});

test('find, hidden by the history view, takes no keys when a wheel without them closes the view', async ({ page }) => {
  // An engine without snapshots: its history has a view of its own.
  await snapshots(false);
  await signIn(page);
  await open(page, TYPED);
  await splitOpen(page, TYPED, OVER);
  const typed = await resourceFrame(page, TYPED);
  const scrolled = await resourceFrame(page, OVER);
  await activateFrame(page, scrolled);
  await scrolled.locator('.xterm').click();
  await page.keyboard.type('alt\r');
  await expect(scrolled.locator('.lem-test-rows')).toContainText('alt screen');
  await page.keyboard.press('Control+Shift+F');
  await expect(scrolled.locator('.lem-find')).toBeVisible();
  await over(page, scrolled);
  await page.mouse.wheel(0, -120);
  await expect(scrolled.locator('.lem-history')).toBeVisible();

  await activateFrame(page, typed);
  await over(page, scrolled);
  await expect
    .poll(async () => {
      for (let i = 0; i < 10; i++) await page.mouse.wheel(0, 400);
      return scrolled.locator('.lem-history').isVisible();
    })
    .toBe(false);
  await page.waitForTimeout(300);
  const t0 = Date.now();
  await page.keyboard.type('k');
  await expect.poll(async () => (await typedInto(TYPED, t0)).length, { message: 'the terminal that had the keys lost them' }).toBeGreaterThan(0);
  await expect(scrolled.locator('.lem-find')).toBeHidden();
});
