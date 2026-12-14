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

// The tiling: panes placed from the
// tree, moved by their headers, resized by their dividers.
//
//   - The cover: a hostile app's pane sees no pointer event
//     while a header or a divider is dragged over it; each of the three
//     parts (capture on the handle, the cover, no slot taking the pointer)
//     is there, each checked on its own.
//   - The settle: after any change of a shown slot's rectangle, a click
//     within SETTLE_MS reaches no frame; after it, the frame has the pointer.
//   - No layout action moves, re-creates or reloads a frame.
//   - Live resize: the panes follow the pointer; a terminal's engine is told
//     its new size once per rest, not at every step.
//   - The fit rule, the drop zones, the keyboard paths.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import {
  RES,
  activate,
  activateFrame,
  contentFrame,
  hostLog,
  open,
  resourceFrame,
  signIn,
  workspace,
  type Res,
} from '../lib/rt.ts';

const SETTLE_MS = 300;

/** The pane header of r. */
const head = (page: Page, r: Res) =>
  workspace(page).getByRole('group', { name: new RegExp(`^(Terminal|App): ${r.label} on `) });

const slot = (page: Page, r: Res) => page.getByTestId(`slot-${r.id}`);

async function boxOf(page: Page, l: ReturnType<Page['getByTestId']>) {
  const b = await l.boundingBox();
  if (b === null) throw new Error('not drawn');
  return b;
}

/** Counts every pointer, mouse and touch event the frame's window sees. */
async function watchPointer(f: Frame): Promise<void> {
  await f.evaluate(() => {
    const w = window as unknown as { __ptr: string[] };
    w.__ptr = [];
    for (const t of [
      'pointerdown',
      'pointermove',
      'pointerup',
      'pointerover',
      'pointerenter',
      'pointercancel',
      'mousedown',
      'mousemove',
      'mouseup',
      'mouseover',
      'click',
      'touchstart',
      'touchmove',
      'touchend',
    ])
      addEventListener(t, (e) => w.__ptr.push(e.type), true);
  });
}
const seen = (f: Frame) => f.evaluate(() => (window as unknown as { __ptr: string[] }).__ptr.slice());

/** termA on the left, the hostile app a1 on the right, a1 given the keys (no
 * focus-guard cover over it: only the drag's cover is between it and the pointer). */
async function setup(page: Page, size = { width: 1440, height: 900 }) {
  await page.setViewportSize(size);
  await signIn(page, 'u1', '/workspaces');
  await expect(page).toHaveURL(/\/workspaces$/);
  await open(page, RES.termA);
  await head(page, RES.termA).getByRole('button', { name: 'Split right' }).click();
  await expect(workspace(page).getByTestId('empty-pane')).toBeVisible();
  await open(page, RES.a1);
  await expect(workspace(page).getByTestId('pane-head')).toHaveCount(2);
  const term = await resourceFrame(page, RES.termA);
  await expect(term.locator('.lem-test-rows')).toContainText('$');
  const app = await contentFrame(page, RES.a1);
  const conn = await resourceFrame(page, RES.a1);
  // Until the frame has the keys: a new tab's give comes once its frame is
  // up, and one landing mid-drag blurs this window, which ends the drag.
  await activateFrame(page, conn);
  await page.waitForTimeout(SETTLE_MS + 100);
  await watchPointer(app);
  await watchPointer(conn);
  return { app, conn };
}

/** A press on the handle, a path of moves over (x, y) points, a release. */
async function drag(page: Page, from: { x: number; y: number }, path: { x: number; y: number }[], end: 'up' | 'escape' = 'up') {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (const p of path) await page.mouse.move(p.x, p.y, { steps: 6 });
  if (end === 'escape') await page.keyboard.press('Escape');
  await page.mouse.up();
}

test.describe('the cover', () => {
  test('a header dragged over a hostile app: the app sees no pointer event, the drop moves the pane', async ({ page }) => {
    const { app, conn } = await setup(page);
    const h = await boxOf(page, head(page, RES.termA).getByTestId('pane-name'));
    const a = await boxOf(page, slot(page, RES.a1));
    await drag(page, { x: h.x + h.width / 2, y: h.y + h.height / 2 }, [
      { x: a.x + a.width / 2, y: a.y + a.height / 2 },
      { x: a.x + a.width * 0.3, y: a.y + a.height * 0.6 },
      { x: a.x + a.width - 10, y: a.y + a.height / 2 },
    ]);
    // Read before the settle ends: the pointer rests over the app.
    expect(await seen(app), "the app saw the header's drag").toEqual([]);
    expect(await seen(conn), "the app's frame saw the header's drag").toEqual([]);
    // Dropped on a1's right side: termA is now to its right.
    await expect
      .poll(async () => (await boxOf(page, slot(page, RES.termA))).x)
      .toBeGreaterThan((await boxOf(page, slot(page, RES.a1))).x);
  });

  test('a divider dragged across a hostile app: the app sees no pointer event', async ({ page }) => {
    const { app, conn } = await setup(page);
    const d = await boxOf(page, workspace(page).getByTestId('divider'));
    const a = await boxOf(page, slot(page, RES.a1));
    await drag(page, { x: d.x + d.width / 2, y: d.y + d.height / 2 }, [
      { x: a.x + a.width * 0.5, y: d.y + d.height / 2 },
      { x: a.x + a.width * 0.2, y: d.y + d.height / 3 },
    ]);
    expect(await seen(app), "the app saw the divider's drag").toEqual([]);
    expect(await seen(conn), "the app's frame saw the divider's drag").toEqual([]);
  });

  test('mid-drag all three parts are there: capture on the handle, the cover on top, no slot taking the pointer', async ({ page }) => {
    await setup(page);
    const h = await boxOf(page, head(page, RES.termA).getByTestId('pane-name'));
    const a = await boxOf(page, slot(page, RES.a1));
    await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
    await page.mouse.down();
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2, { steps: 8 });
    const at = { x: a.x + a.width / 2, y: a.y + a.height / 2 };
    expect(
      await head(page, RES.termA).getAttribute('data-captured'),
      'the header did not hold the pointer',
    ).toBe('true');
    expect(
      await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.getAttribute('data-testid') ?? null, at),
      'no cover over the app mid-drag',
    ).toBe('drag-cover');
    for (const r of [RES.a1, RES.termA])
      expect(
        await slot(page, r).evaluate((e) => getComputedStyle(e).pointerEvents),
        'a slot took the pointer mid-drag',
      ).toBe('none');
    // Escape ends it: nothing moved, and the frames get the pointer back after the settle.
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await expect(page.getByTestId('drag-cover')).toHaveCount(0);
    await expect.poll(() => slot(page, RES.a1).evaluate((e) => getComputedStyle(e).pointerEvents)).toBe('auto');
    expect((await boxOf(page, slot(page, RES.termA))).x).toBeLessThan((await boxOf(page, slot(page, RES.a1))).x);
  });

  test('a press on a header, before it moves: no slot takes the pointer', async ({ page }) => {
    await setup(page);
    const h = await boxOf(page, head(page, RES.termA).getByTestId('pane-name'));
    await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
    await page.mouse.down();
    expect(
      await slot(page, RES.a1).evaluate((e) => getComputedStyle(e).pointerEvents),
      'a slot took the pointer during a press on a handle',
    ).toBe('none');
    await page.mouse.up();
  });
});

test('a divider takes the pointer over its whole hit area, and that area overlaps no frame', async ({ page }) => {
  await setup(page);
  const d = await boxOf(page, workspace(page).getByTestId('divider'));
  expect(d.width, 'the hit area is 8 px on a fine pointer').toBeGreaterThanOrEqual(8);
  for (const r of [RES.termA, RES.a1]) {
    const f = await boxOf(page, slot(page, r).locator('iframe').first());
    const apart = f.x + f.width <= d.x + 0.5 || d.x + d.width <= f.x + 0.5;
    expect(apart, `the divider's hit area overlaps ${r.label}'s frame`).toBe(true);
  }
  // Each edge of the hit area is the divider's.
  for (const x of [d.x + 0.5, d.x + d.width - 0.5])
    expect(
      await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.getAttribute('data-testid') ?? null, { x, y: d.y + d.height / 2 }),
      "a point of the divider's hit area is not the divider's",
    ).toBe('divider');
});

test.describe('touch', () => {
  test.use({ hasTouch: true });

  test('a coarse pointer: the divider takes 24 px, still over no frame', async ({ page }) => {
    await setup(page);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'the pointer is coarse').toBe(true);
    const d = await boxOf(page, workspace(page).getByTestId('divider'));
    expect(d.width, 'the hit area is under 24 px on a coarse pointer').toBeGreaterThanOrEqual(24);
    for (const r of [RES.termA, RES.a1]) {
      const f = await boxOf(page, slot(page, r).locator('iframe').first());
      const apart = f.x + f.width <= d.x + 0.5 || d.x + d.width <= f.x + 0.5;
      expect(apart, `the divider's hit area overlaps ${r.label}'s frame`).toBe(true);
    }
  });

  test('a second finger on another handle starts nothing, and its release ends nothing', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'touch moves are sent through the DevTools protocol');
    await setup(page);
    const h = await boxOf(page, head(page, RES.termA).getByTestId('pane-name'));
    const d = await boxOf(page, workspace(page).getByTestId('divider'));
    const a = await boxOf(page, slot(page, RES.a1));
    const cdp = await page.context().newCDPSession(page);
    const p0 = { id: 0, x: h.x + h.width / 2, y: h.y + h.height / 2 };
    const p1 = { id: 1, x: d.x + d.width / 2, y: d.y + d.height / 2 };
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: { id: number; x: number; y: number }[]) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points });
    const panes = workspace(page).getByTestId('panes');
    // The first finger presses termA's header; a second presses the divider, then lifts.
    await touch('touchStart', [p0]);
    await expect(panes).toHaveAttribute('data-dragging', 'press');
    await touch('touchStart', [p0, p1]);
    // The second finger lifts (the protocol: a touch left out of the list is released).
    await touch('touchMove', [p0]);
    await page.waitForTimeout(100);
    expect(await panes.getAttribute('data-dragging'), "the second finger ended the first one's press").toBe('press');
    expect(
      await slot(page, RES.a1).evaluate((e) => getComputedStyle(e).pointerEvents),
      'a slot took the pointer while the first finger still pressed',
    ).toBe('none');
    // The first finger's drag goes on to its drop.
    const to = { x: a.x + a.width * 0.85, y: a.y + a.height / 2 };
    for (let i = 1; i <= 12; i++)
      await touch('touchMove', [{ id: 0, x: p0.x + ((to.x - p0.x) * i) / 12, y: p0.y + ((to.y - p0.y) * i) / 12 }]);
    await expect(panes).toHaveAttribute('data-dragging', 'move');
    await touch('touchEnd', []);
    await expect
      .poll(async () => (await boxOf(page, slot(page, RES.termA))).x)
      .toBeGreaterThan((await boxOf(page, slot(page, RES.a1))).x);
  });

  test('a header dragged by touch over a hostile app: the app sees no event, the drop moves the pane', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'touch moves are sent through the DevTools protocol');
    const { app, conn } = await setup(page);
    const h = await boxOf(page, head(page, RES.termA).getByTestId('pane-name'));
    const a = await boxOf(page, slot(page, RES.a1));
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', x = 0, y = 0) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    const from = { x: h.x + h.width / 2, y: h.y + h.height / 2 };
    const to = { x: a.x + a.width * 0.85, y: a.y + a.height / 2 };
    await touch('touchStart', from.x, from.y);
    for (let i = 1; i <= 20; i++) await touch('touchMove', from.x + ((to.x - from.x) * i) / 20, from.y + ((to.y - from.y) * i) / 20);
    await expect(workspace(page).getByTestId('drop-outline')).toHaveAttribute('data-zone', 'right');
    await touch('touchEnd');
    expect(await seen(app), 'the app saw the touch drag').toEqual([]);
    expect(await seen(conn), "the app's frame saw the touch drag").toEqual([]);
    await expect
      .poll(async () => (await boxOf(page, slot(page, RES.termA))).x)
      .toBeGreaterThan((await boxOf(page, slot(page, RES.a1))).x);
  });
});

test.describe('the settle', () => {
  test('a click right after a drop lands in no frame; after the settle the frame has the pointer', async ({ page }) => {
    const { app } = await setup(page);
    const h = await boxOf(page, head(page, RES.termA).getByTestId('pane-name'));
    const a = await boxOf(page, slot(page, RES.a1));
    // termA dropped on a1's centre: they swap; a1 is now on the left.
    await drag(page, { x: h.x + h.width / 2, y: h.y + h.height / 2 }, [{ x: a.x + a.width / 2, y: a.y + a.height / 2 }]);
    const moved = await boxOf(page, slot(page, RES.a1));
    expect(moved.x).toBeLessThan(a.x);
    await page.mouse.click(moved.x + moved.width / 2, moved.y + moved.height / 2);
    expect(
      (await seen(app)).filter((t) => t === 'pointerdown' || t === 'click'),
      'a click within the settle reached the app moved under it',
    ).toEqual([]);
    // That click was the dashboard's (the keys went to the Workspace). After
    // the settle the pane takes the pointer again: a press gives it the keys,
    // and the next reaches the app.
    await page.waitForTimeout(SETTLE_MS + 200);
    await activate(page, RES.a1);
    // The cover goes as the give starts and the pane has the pointer a moment
    // later (CI's Chromium: a single click sent at once was lost), so the
    // click is tried again until one reaches the app.
    await expect
      .poll(async () => {
        await page.mouse.click(moved.x + moved.width / 2, moved.y + moved.height / 2);
        return (await seen(app)).includes('pointerdown');
      })
      .toBe(true);
  });

  test('a header a change moved under the pointer: a click on it within the settle gives its pane no keys', async ({ page }) => {
    await setup(page);
    await activate(page, RES.termA);
    await page.waitForTimeout(SETTLE_MS + 100);
    // The panes move (three keyboard steps right): a1's header comes under
    // where the user is about to click.
    const sep = workspace(page).getByTestId('divider');
    await sep.focus();
    for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight');
    await expect(sep).toHaveAttribute('aria-valuenow', '65');
    const n = await boxOf(page, head(page, RES.a1).getByTestId('pane-name'));
    await page.mouse.click(n.x + n.width / 2, n.y + n.height / 2);
    await page.waitForTimeout(400);
    await expect(slot(page, RES.a1), 'the click within the settle gave the pane moved under it the keys').not.toHaveAttribute(
      'data-keys',
      'true',
    );
    await expect(page.getByTestId(`cover-${RES.a1.id}`)).toHaveCount(1);
    // After the settle (the commit of the steps moved nothing more) the same
    // click is the user's: a1 gets the keys.
    await expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
    await expect(head(page, RES.a1)).not.toHaveAttribute('data-inert', 'true');
    await page.mouse.click(n.x + n.width / 2, n.y + n.height / 2);
    await expect(slot(page, RES.a1)).toHaveAttribute('data-keys', 'true');
  });

  test('the same after a change that is no drag: a divider stepped from the keyboard', async ({ page }) => {
    const { app } = await setup(page);
    const before = await boxOf(page, slot(page, RES.a1));
    await workspace(page).getByTestId('divider').focus();
    await page.keyboard.press('Home');
    await expect.poll(async () => (await boxOf(page, slot(page, RES.a1))).x).toBeLessThan(before.x);
    const now = await boxOf(page, slot(page, RES.a1));
    await page.mouse.click(now.x + 20, now.y + now.height / 2);
    expect(
      (await seen(app)).filter((t) => t === 'pointerdown' || t === 'click'),
      'a click within the settle reached the app',
    ).toEqual([]);
  });
});

test.describe('frames and sizes', () => {
  test('no layout action moves, re-creates or reloads a frame', async ({ page }) => {
    const { app, conn } = await setup(page);
    const term = await resourceFrame(page, RES.termA);
    for (const f of [app, conn, term]) await f.evaluate(() => ((window as unknown as { __alive: number }).__alive = 1));
    // Every frame's element, in document order; and a record of any node
    // holding a frame taken out of the DOM or put into it (a move within its
    // parent is both).
    await page.evaluate(() => {
      const w = window as unknown as { __frames: Element[]; __moved: string[] };
      w.__frames = [...document.querySelectorAll('iframe')];
      w.__moved = [];
      const holds = (n: Node) => n instanceof Element && (n.tagName === 'IFRAME' || n.querySelector('iframe') !== null);
      new MutationObserver((records) => {
        for (const r of records) {
          for (const n of r.removedNodes) if (holds(n)) w.__moved.push(`removed ${(n as Element).outerHTML.slice(0, 80)}`);
          for (const n of r.addedNodes) if (holds(n)) w.__moved.push(`added ${(n as Element).outerHTML.slice(0, 80)}`);
        }
      }).observe(document.body, { childList: true, subtree: true });
    });
    const check = async (what: string) => {
      const r = await page.evaluate(() => {
        const w = window as unknown as { __frames: Element[]; __moved: string[] };
        const now = [...document.querySelectorAll('iframe')];
        return {
          same: w.__frames.length === now.length && w.__frames.every((e, i) => e === now[i] && e.isConnected),
          moved: w.__moved.slice(),
        };
      });
      expect(r.moved, `${what} moved or re-created a frame`).toEqual([]);
      expect(r.same, `${what} changed the frames or their order`).toBe(true);
    };
    // A press on a header waits out the settle, as a user's would: through
    // it the headers take no pointer.
    const settled = () => expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
    const centreOf = async (l: ReturnType<Page['getByTestId']>) => {
      const b = await boxOf(page, l);
      return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    };
    // Split (an empty pane), zoom and unzoom.
    await head(page, RES.a1).getByRole('button', { name: 'Split down' }).click();
    await check('split');
    await head(page, RES.termA).getByRole('button', { name: 'Zoom' }).click();
    await head(page, RES.termA).getByRole('button', { name: 'Unzoom' }).click();
    await check('zoom');
    // A swap (a centre drop), an edge drop, a keyboard step.
    // Each drag asserted to have happened, so a missed one cannot pass.
    await settled();
    await drag(page, await centreOf(head(page, RES.termA).getByTestId('pane-name')), [await centreOf(slot(page, RES.a1))]);
    await expect
      .poll(async () => (await boxOf(page, slot(page, RES.termA))).x, { message: 'the swap did not happen' })
      .toBeGreaterThan((await boxOf(page, slot(page, RES.a1))).x);
    await check('a swap');
    const ws = await boxOf(page, workspace(page).getByTestId('panes'));
    await settled();
    await drag(page, await centreOf(head(page, RES.termA).getByTestId('pane-name')), [{ x: ws.x + ws.width / 2, y: ws.y + ws.height - 5 }]);
    await expect
      .poll(async () => (await boxOf(page, slot(page, RES.termA))).width, { message: 'the edge drop did not happen' })
      .toBeGreaterThan(ws.width - 20);
    expect((await boxOf(page, slot(page, RES.termA))).y).toBeGreaterThan((await boxOf(page, slot(page, RES.a1))).y);
    await check('an edge drop');
    await workspace(page).getByTestId('divider').first().focus();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await page.waitForTimeout(500);
    await check('a keyboard step');
    // A new workspace and back; a1 dropped on its entry; that workspace shown and left.
    await page.getByRole('button', { name: 'New workspace' }).first().click();
    await page.getByRole('button', { name: /workspace 1 of 2/ }).click();
    await page.waitForTimeout(SETTLE_MS + 100);
    await settled();
    await drag(page, await centreOf(head(page, RES.a1).getByTestId('pane-name')), [
      await centreOf(page.locator('[data-ws-entry]').nth(1)),
    ]);
    await expect(slot(page, RES.a1)).toBeHidden();
    await check('a drop on another workspace');
    await page.getByRole('button', { name: /workspace 2 of 2/ }).click();
    await expect(slot(page, RES.a1)).toBeVisible();
    await page.getByRole('button', { name: /workspace 1 of 2/ }).click();
    await check('a workspace switch');
    // The workspaces reordered: the second dragged above the first.
    const first = await boxOf(page, page.locator('[data-ws-entry]').nth(0));
    await drag(page, await centreOf(page.locator('[data-ws-entry]').nth(1)), [{ x: first.x + first.width / 2, y: first.y + 2 }]);
    await expect(page.getByRole('button', { name: /workspace 2 of 2/ })).toHaveAttribute('aria-current', 'true');
    await check('a reorder');
    for (const f of [app, conn, term])
      expect(await f.evaluate(() => (window as unknown as { __alive?: number }).__alive), 'a frame reloaded').toBe(1);
  });

  test('a divider stepped from the keyboard: the terminal’s engine is told once, after the last step', async ({ page }) => {
    await setup(page);
    await page.waitForTimeout(500);
    const before = (await hostLog('resize')).length;
    await workspace(page).getByTestId('divider').focus();
    // Four steps left: termA from 50 % to 30 %, each pane still past the fit rule's 280 px.
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press('ArrowLeft');
      await page.waitForTimeout(100);
    }
    await page.waitForTimeout(1500);
    const sent = (await hostLog('resize')).length - before;
    expect(sent, '[regression] the terminal was resized at each key press').toBeLessThanOrEqual(2);
    expect(sent).toBeGreaterThanOrEqual(1);
  });

  test('a divider dragged live: the panes follow the pointer; the terminal’s engine is told once per rest, not per step', async ({ page }) => {
    await setup(page);
    await page.waitForTimeout(500);
    const before = (await hostLog('resize')).length;
    // The tiling places its divider from the box it measured, and a loaded
    // WebKit can measure late: the divider stood at the box's corner, 0 px
    // tall, after the panes were drawn. Press it once it stands at a1's
    // left edge, where the drag below expects it.
    const divider = workspace(page).getByTestId('divider');
    await expect
      .poll(async () => {
        const [b, a] = [await boxOf(page, divider), await boxOf(page, head(page, RES.a1))];
        return b.height > 0 && a.x >= b.x && a.x <= b.x + b.width + 8;
      })
      .toBe(true);
    const d = await boxOf(page, divider);
    const a0 = await boxOf(page, head(page, RES.a1));
    await page.mouse.move(d.x + d.width / 2, d.y + d.height / 2);
    await page.mouse.down();
    for (let i = 1; i <= 60; i++) await page.mouse.move(d.x + d.width / 2 + i * 4, d.y + d.height / 2);
    // Live: a1's header moved with the pointer before the release.
    expect((await boxOf(page, head(page, RES.a1))).x).toBeGreaterThan(a0.x + 100);
    await page.mouse.up();
    await page.waitForTimeout(1500);
    const sent = (await hostLog('resize')).length - before;
    expect(sent, '[regression] the terminal was resized at each step').toBeLessThanOrEqual(2);
    expect(sent).toBeGreaterThanOrEqual(1);
  });
});

test.describe('the fit rule, the drops, the keyboard', () => {
  test('a workspace that cannot give each pane 280 × 160 shows one pane, its tree kept', async ({ page }) => {
    await setup(page);
    await page.setViewportSize({ width: 800, height: 600 });
    await expect(workspace(page).getByTestId('panes')).toHaveAttribute('data-cramped', 'true');
    await expect(workspace(page).getByTestId('pane-head')).toHaveCount(1);
    await expect(workspace(page).getByTestId('pane-chip')).toHaveCount(2);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(workspace(page).getByTestId('pane-head')).toHaveCount(2);
  });

  test('a split the box cannot fit is disabled: no action flips tiled panes to one at a time', async ({ page }) => {
    // About 750 px of panes: two side by side fit, a third beside them would not.
    await setup(page, { width: 1000, height: 700 });
    const right = head(page, RES.termA).getByRole('button', { name: 'Split right' });
    const down = head(page, RES.termA).getByRole('button', { name: 'Split down' });
    await expect(right).toBeDisabled();
    await expect(right).toHaveAttribute('aria-disabled', 'true');
    await expect(down).toBeEnabled();
    await right.click({ force: true });
    await expect(workspace(page).getByTestId('pane-head')).toHaveCount(2);
    await expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-cramped', 'true');
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(right).toBeEnabled();
  });

  test('the five zones and the outer edges: each outline mid-drag, each drop where it said', async ({ page }) => {
    await setup(page);
    const h = await boxOf(page, head(page, RES.termA).getByTestId('pane-name'));
    const a = await boxOf(page, slot(page, RES.a1));
    const zones: [string, number, number][] = [
      ['left', 0.1, 0.5],
      ['right', 0.9, 0.5],
      ['top', 0.5, 0.1],
      ['bottom', 0.5, 0.9],
      ['centre', 0.5, 0.5],
    ];
    await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
    await page.mouse.down();
    for (const [z, fx, fy] of zones) {
      await page.mouse.move(a.x + a.width * fx, a.y + a.height * fy, { steps: 5 });
      await expect(workspace(page).getByTestId('drop-outline')).toHaveAttribute('data-zone', z);
    }
    const ws = await boxOf(page, workspace(page).getByTestId('panes'));
    await page.mouse.move(ws.x + ws.width / 2, ws.y + ws.height - 4, { steps: 5 });
    await expect(workspace(page).getByTestId('drop-outline')).toHaveAttribute('data-zone', 'edge-bottom');
    await page.mouse.up();
    // termA spans the bottom edge: below a1, full width.
    await expect.poll(async () => (await boxOf(page, slot(page, RES.termA))).y).toBeGreaterThan(a.y + 50);
    expect((await boxOf(page, slot(page, RES.termA))).width).toBeGreaterThan(ws.width - 20);
  });

  test('the keyboard: headers in tree order, a separator that steps 5 %, the Move items', async ({ page }) => {
    await setup(page);
    const heads = await workspace(page).getByTestId('pane-head').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
    expect(heads).toEqual([`Terminal: ${RES.termA.label} on alpha`, `App: ${RES.a1.label} on alpha`]);
    const sep = workspace(page).getByRole('separator', { name: 'Resize panes' });
    await expect(sep).toHaveAttribute('aria-orientation', 'vertical');
    await expect(sep).toHaveAttribute('aria-valuenow', '50');
    await sep.focus();
    await page.keyboard.press('ArrowRight');
    await expect(sep).toHaveAttribute('aria-valuenow', '55');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await expect(sep).toHaveAttribute('aria-valuenow', '45');
    await page.waitForTimeout(400);
    // Move right from the header's menu: the panes trade places.
    await head(page, RES.termA).getByRole('button', { name: /^More:/ }).click();
    await page.getByRole('menuitem', { name: 'Move right' }).click();
    await expect.poll(async () => (await boxOf(page, slot(page, RES.termA))).x).toBeGreaterThan((await boxOf(page, slot(page, RES.a1))).x);
    // Enter on a header's name gives its pane the keys.
    await head(page, RES.termA).getByTestId('pane-name').focus();
    await page.keyboard.press('Enter');
    await expect(slot(page, RES.termA)).toHaveAttribute('data-keys', 'true');
  });

  test('a phone: one pane at a time, chips to switch, the workspace as a menu', async ({ page }) => {
    await setup(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId('phone-bar')).toBeVisible();
    await expect(page.getByRole('button', { name: /^Workspace: / })).toBeVisible();
    await expect(workspace(page).getByTestId('pane-head')).toHaveCount(1);
    // The chips take no tap through the settle (the resize moved them).
    await expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
    await page.getByTestId('pane-chip').filter({ hasText: RES.termA.label }).click();
    await expect(head(page, RES.termA)).toBeVisible();
    await expect(slot(page, RES.a1)).toBeHidden();
  });

  test('/workspace goes to /workspaces with the switch on', async ({ page }) => {
    await signIn(page, 'u1', '/workspace');
    await expect(page).toHaveURL(/\/workspaces$/);
    await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: /^Workspaces/ })).toBeVisible();
  });
});
