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

// A guest's pane on a phone (docs/design/sharing.md §3.7): with the
// on-screen keyboard up, or in landscape, Lem's mark of someone else's
// terminal and the owner's name stay on screen, above the frame (never over
// what the terminal draws), on one line, and the terminal keeps a usable
// height; in full screen that line is all that is left over the frame. The
// keyboard is emulated as in keybar.spec.ts: the page's viewport loses its
// height (Android's Chrome shrinks it so). RT_SCREENS=1 also takes the
// screens (out/playwright/screens/guest-phone/).

import type { Frame, Locator, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, SECURE, activateFrame, resourceFrame, workspace } from '../lib/rt.ts';
import { openAsViewer } from '../lib/viewer.ts';

const T = RES.termA;
const PHONE = { width: 390, height: 844 };
/** An on-screen keyboard's height, about an iPhone's. */
const KB = 300;
/** Safari's visible page on that phone, portrait, and its keyboard with
 * the suggestions row (keybar.spec.ts): the tightest case, 390 x 328. */
const SAFARI = { width: 390, height: 664 - 336 };
/** A narrow Android phone. */
const NARROW = { width: 360, height: 640 };
/** Full screen's bar may take two lines (never cut) where one is short of
 * room: Exit and the count sit at its end. */
const FULL_TALL = 64;
/** The fewest rows a guest's terminal keeps, the keyboard up. */
const ROWS = 8;
/** The frame's least height, in CSS pixels, at a phone's size. */
const FLOOR = 150;
const OUT = './results/screens/guest-phone';

test.use({
  viewport: PHONE,
  hasTouch: true,
  deviceScaleFactor: 3,
  // Firefox has no isMobile; hasTouch alone gives it touch events.
  isMobile: async ({ browserName }, use) => use(browserName !== 'firefox'),
});

const keyboardUp = (page: Page) => page.setViewportSize({ width: PHONE.width, height: PHONE.height - KB });

async function shot(page: Page, browserName: string, name: string): Promise<void> {
  if (process.env.RT_SCREENS !== '1' || browserName !== 'chromium') return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/${name}.png` });
}

const rowsOf = (f: Frame) => f.evaluate(() => document.querySelectorAll('.lem-test-rows > div').length);
const keyBar = (f: Frame) => f.getByRole('toolbar', { name: 'Terminal keys' });

type Box = { x: number; y: number; width: number; height: number };

/** Whether the element under el's centre is el or in it: nothing covers it, nothing cuts it there. Its box is read
 * in the same task as the hit, so a layout moving in between (WebKit's scroll to the focused grid) cannot put the
 * point beside it. */
const hitAt = (el: Locator) =>
  el.evaluate((n) => {
    const r = n.getBoundingClientRect();
    const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return at !== null && (at === n || n.contains(at));
  });

/**
 * The layout settles after a resize before el is measured or pressed: el is
 * still for 600 ms. On a phone the chrome steps aside 200 ms after the
 * keyboard comes up (CHROME_AWAY_AFTER), and on WebKit the Workspace then
 * scrolls to the terminal's grid when it has the keys (a guest's pane opens
 * with them), 200 to 420 ms after the resize (measured on this branch; main's
 * grid never had them on WebKit, and nothing scrolled). A box read, or a
 * click aimed, before that lands beside el.
 */
async function settled(page: Page, el: Locator): Promise<void> {
  await expect
    .poll(async () => {
      const seen: (Box | null)[] = [];
      for (let i = 0; i < 4; i++) {
        if (i > 0) await page.waitForTimeout(200);
        seen.push(await el.boundingBox());
      }
      return seen.every((x) => x !== null && x.x === seen[0]?.x && x.y === seen[0]?.y);
    }, { timeout: 15_000 })
    .toBe(true);
}

/**
 * The guest's line (the pane head's, or full screen's bar): Lem's mark,
 * "by" and the owner's name, and View only or Can type, each whole on
 * screen and reachable, and above the frame (never over it, where the
 * terminal's own output is drawn); the mark and the name side by side;
 * the line at most `tall` high (one line: a touch target); the frame at
 * least FLOOR high.
 */
async function markedAndTall(page: Page, line: Locator, what: string, tall = 44): Promise<void> {
  const marker = line.getByTestId('guest-marker');
  const owner = line.getByTestId('share-owner');
  const badge = line.getByTestId(/^(view-only|can-type)$/);
  await expect(line).toHaveAttribute('data-compact', 'true');
  await expect(marker, `${SECURE} ${what}: no mark of someone else's terminal`).toBeVisible();
  await settled(page, marker);
  await expect(marker).toHaveText('Shared with you');
  await expect(owner, `${SECURE} ${what}: the owner's name is not shown`).toBeVisible();
  await expect(owner).toHaveText('Shared by Alice Martin');
  await expect(owner.getByText('by', { exact: true }), `${SECURE} ${what}: the name is not introduced`).toBeVisible();
  await expect(owner.getByTitle('Alice Martin')).toBeVisible();
  await expect(badge, `${SECURE} ${what}: no View only or Can type`).toBeVisible();
  const vp = page.viewportSize();
  const m = await marker.boundingBox();
  const o = await owner.boundingBox();
  const b = await badge.boundingBox();
  const l = await line.boundingBox();
  const s = await page.getByTestId(`slot-${T.id}`).boundingBox();
  if (vp === null || m === null || o === null || b === null || l === null || s === null) throw new Error('no box');
  const onScreen = (x: Box) => x.x >= 0 && x.y >= 0 && x.x + x.width <= vp.width + 0.5 && x.y + x.height <= vp.height + 0.5;
  const inLine = (x: Box) => x.x >= l.x - 0.5 && x.x + x.width <= l.x + l.width + 0.5;
  for (const [name, el, box] of [['mark', marker, m], ['badge', badge, b]] as const) {
    expect(onScreen(box) && inLine(box), `${SECURE} ${what}: the ${name} runs off the screen or the line: ${JSON.stringify({ box, l, vp })}`).toBe(true);
    expect(await hitAt(el), `${SECURE} ${what}: the ${name} is covered or cut at its centre`).toBe(true);
    expect(box.y + box.height <= s.y + 0.5, `${SECURE} ${what}: the ${name} is not above the frame: ${JSON.stringify({ box, s })}`).toBe(true);
  }
  expect(onScreen(o) && inLine(o) && o.width >= 40, `${SECURE} ${what}: the owner's name runs off the screen or is cut to nothing: ${JSON.stringify({ o, vp })}`).toBe(true);
  expect(Math.abs(m.y + m.height / 2 - (o.y + o.height / 2)), `${what}: the name is not beside the mark`).toBeLessThanOrEqual(4);
  expect(l.height, `${what}: the line is ${l.height} px high`).toBeLessThanOrEqual(tall);
  expect(s.height, `${what}: the frame is ${s.height} px high`).toBeGreaterThanOrEqual(FLOOR);
}

/** Full screen in the page alone, as on an iPhone (Safari there has no
 * element fullscreen; a window in the browser's cannot be resized here). */
async function fullScreen(page: Page): Promise<Locator> {
  await page.evaluate(() => {
    Element.prototype.requestFullscreen = () => Promise.reject(new Error('no fullscreen on this phone'));
  });
  const ws = workspace(page);
  const button = ws.getByRole('button', { name: `Full screen: ${T.label}` });
  // Pressed with the chrome away, it stays away until the press ends (the
  // press takes the focus from the terminal: lib/viewport.ts,
  // useStillWhilePressed), so the click lands on the button.
  await settled(page, button);
  await button.click();
  await expect(ws).toHaveAttribute('data-full', 'page');
  const bar = ws.getByTestId('guest-bar');
  await expect(bar).toBeVisible();
  return bar;
}

/** Exit full screen: whole on screen, and the element under its centre. */
async function exitReachable(page: Page, bar: Locator, what: string): Promise<void> {
  const exit = bar.getByTestId('exit-full');
  await expect(exit).toBeVisible();
  const vp = page.viewportSize();
  const e = await exit.boundingBox();
  if (vp === null || e === null) throw new Error('no box');
  expect(e.x >= 0 && e.y >= 0 && e.x + e.width <= vp.width + 0.5 && e.y + e.height <= vp.height + 0.5,
    `${what}: Exit full screen runs off the screen: ${JSON.stringify({ e, vp })}`).toBe(true);
  expect(await hitAt(exit), `${what}: Exit full screen is covered or cut at its centre`).toBe(true);
}

test.describe('a guest on a phone', () => {
  test.skip(({ browserName }) => browserName === 'firefox', 'Chromium and WebKit only (no isMobile on Firefox)');

  test('[secure] a Can view guest, the keyboard up or in landscape: the mark and the owner on one line over the pane, the frame usable', async ({ page, browserName }) => {
    await openAsViewer(page);
    const f = await resourceFrame(page, T);
    await expect(f.locator('.lem-test-rows')).toContainText('lem-rt view');
    // The pane opened with the keys: its grid has them before the resize
    // (WebKit refuses the grid's focus for up to about 600 ms, term.js
    // focusGrid), so the page's scroll to it is the resize's (markedAndTall).
    await expect
      .poll(() => f.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea') === true))
      .toBe(true);
    const line = workspace(page).getByTestId('shared-line');
    await expect(line.getByTestId('view-only')).toBeVisible();
    await expect(line.getByTestId('view-size')).toHaveText(/100×30$/);
    await shot(page, browserName, 'view-portrait');
    await keyboardUp(page);
    await shot(page, browserName, 'view-keyboard');
    await markedAndTall(page, line, 'a viewer, the keyboard up');
    await page.setViewportSize({ width: PHONE.height, height: PHONE.width });
    await shot(page, browserName, 'view-landscape');
    await markedAndTall(page, line, 'a viewer, in landscape');
  });

  test('[secure] a Can type guest, the keyboard up: the mark and the owner on one line over the pane, and the terminal keeps its rows; full screen keeps only that line', async ({ page, browserName }) => {
    await openAsViewer(page, { typist: true });
    const f = await resourceFrame(page, T);
    await expect(f.locator('.lem-test-rows')).toContainText('$');
    const ws = workspace(page);
    const line = ws.getByTestId('shared-line');
    await expect(line).toContainText('Can type');
    await activateFrame(page, f, { tap: true });
    await f.locator('.xterm').tap();
    const rowsDown = await rowsOf(f);
    await keyboardUp(page);
    // The key bar comes up over the keyboard: the grid refits above it.
    await expect(keyBar(f)).toBeVisible();
    // Typing in a terminal on a phone: the top bar and the tab strip step
    // aside; the pane head and the guest's line stay, and so does the bar.
    await expect(ws).toHaveAttribute('data-typing', 'true');
    await expect(page.getByRole('banner')).toBeHidden();
    await expect(ws.getByTestId('workspace-tabs')).toBeHidden();
    await expect(ws.getByRole('button', { name: `Full screen: ${T.label}` })).toBeVisible();
    await expect(keyBar(f)).toBeVisible();
    await shot(page, browserName, 'type-keyboard');
    await markedAndTall(page, line, 'a typist, the keyboard up');
    await expect.poll(() => rowsOf(f), { message: 'the terminal keeps too few rows with the keyboard up' })
      .toBeGreaterThanOrEqual(ROWS);
    // Safari's visible page with its keyboard up, out of full screen: the
    // rows left are said.
    await page.setViewportSize(SAFARI);
    await expect(keyBar(f)).toBeVisible();
    await shot(page, browserName, 'type-safari-keyboard');
    await markedAndTall(page, line, 'a typist, Safari\'s keyboard up');
    console.log(`a typist, Safari's keyboard up, out of full screen: ${await rowsOf(f)} rows`);
    // The keyboard goes down: the chrome is back, and the rows.
    await page.setViewportSize(PHONE);
    await expect(ws).not.toHaveAttribute('data-typing', /./);
    await expect(page.getByRole('banner')).toBeVisible();
    await expect(ws.getByTestId('workspace-tabs')).toBeVisible();
    await expect(keyBar(f)).toBeHidden();
    await expect.poll(() => rowsOf(f)).toBe(rowsDown);

    // Full screen, at Safari's visible page with its keyboard up: only the
    // guest's line over the frame; who else is here, counted; Exit.
    await page.setViewportSize({ width: PHONE.width, height: 664 });
    const bar = await fullScreen(page);
    await activateFrame(page, f, { tap: true });
    await f.locator('.xterm').tap();
    await page.setViewportSize(SAFARI);
    await expect(keyBar(f)).toBeVisible();
    await expect(bar.getByTestId('presence-pill')).toHaveText('1');
    await expect(bar.getByTestId('presence-pill').getByRole('status')).toHaveAttribute('aria-label', 'Connected now: Alice Martin (owner)');
    await shot(page, browserName, 'type-full-safari-keyboard');
    await markedAndTall(page, bar, 'a typist in full screen, Safari\'s keyboard up', FULL_TALL);
    await exitReachable(page, bar, 'a typist in full screen');
    await expect.poll(() => rowsOf(f), { message: 'full screen keeps too few rows with the keyboard up' })
      .toBeGreaterThanOrEqual(ROWS);
    await bar.getByTestId('exit-full').click();
    await expect(bar).toHaveCount(0);
  });

  test('[secure] a Can view guest in full screen on a 360 px phone: the mark, the owner, View only and Exit all whole and reachable', async ({ page, browserName }) => {
    await page.setViewportSize(NARROW);
    await openAsViewer(page);
    const f = await resourceFrame(page, T);
    await expect(f.locator('.lem-test-rows')).toContainText('lem-rt view');
    const bar = await fullScreen(page);
    await expect(bar.getByTestId('view-size')).toHaveText(/100×30$/);
    await expect(bar.getByTestId('presence-pill')).toHaveText('1');
    await shot(page, browserName, 'view-full-360');
    await exitReachable(page, bar, 'a viewer in full screen at 360 px');
    await markedAndTall(page, bar, 'a viewer in full screen at 360 px', FULL_TALL);
    // Exit still works.
    await bar.getByTestId('exit-full').click();
    await expect(bar).toHaveCount(0);
    // And out of full screen at that width: the pane head's line, one line.
    await markedAndTall(page, workspace(page).getByTestId('shared-line'), 'a viewer at 360 px');
    await shot(page, browserName, 'view-360');
  });
});
