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

// The menus of the Workspaces view (LEM_PANES on): a pane header's More, the
// empty pane's More, a workspace entry's menu, the View menu (the sidebar's
// foot and the hidden sidebar's strip) and the phone bar's menus.
//
//   - Seen: every item of an open menu is drawn inside the window, and its
//     centre and its corners hit-test to the item itself (no pane, header,
//     divider or frame over it, no ancestor clipping it). Read from the page
//     as it is: a Playwright click scrolls an overflow-hidden ancestor to
//     bring an item into view, which is how a click on a clipped item
//     passed (the field report: the More menu could not be seen).
//   - [secure] A menu over a hostile app's pane: choosing an item, or an
//     outside press that closes the menu, reaches no frame (ADR-0015 §5.2);
//     the menu gives no frame the keys.
//   - Closing: Escape, an outside press, a change of the panes' rectangles.

import type { Frame, Locator, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import {
  RES,
  SECURE,
  activate,
  contentFrame,
  open,
  resourceFrame,
  setGlobalHooks,
  signIn,
  workspace,
  type Res,
} from '../lib/rt.ts';

test.afterEach(async () => {
  await setGlobalHooks([]);
});

const SETTLE_MS = 300;

/** r's pane header (by resource: termA and termB are both "shell"). */
const head = (page: Page, r: Res) =>
  workspace(page).getByTestId('pane-head').filter({ has: page.getByTestId(`tab-${r.id}`) });
const more = (page: Page, r: Res) => head(page, r).getByRole('button', { name: /^More:/ });
const slot = (page: Page, r: Res) => page.getByTestId(`slot-${r.id}`);

async function boxOf(l: Locator) {
  const b = await l.boundingBox();
  if (b === null) throw new Error('not drawn');
  return b;
}

/** What keeps each item of the open menu from being seen: outside the
 * window, or another element at its centre or near a corner. Read from the
 * page as it is (no ancestor scrolled, no Playwright actionability). */
function unseen(menu: Locator): Promise<string[]> {
  return menu.evaluate((m) => {
    const name = (e: Element | null): string => {
      if (e === null) return 'nothing';
      const id = e.getAttribute('data-testid');
      return `<${e.tagName.toLowerCase()}${id === null ? '' : ` data-testid=${id}`}${
        e.getAttribute('role') === null ? '' : ` role=${e.getAttribute('role')}`
      }>`;
    };
    const out: string[] = [];
    const items = Array.from(m.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    if (items.length === 0) out.push('no items');
    for (const item of items) {
      const label = (item.textContent ?? '').trim();
      // A menu taller than the room there is scrolls: the item brought into
      // its view by the menu's own scroll, never an ancestor's.
      const mr = m.getBoundingClientRect();
      const top = mr.top + m.clientTop;
      const bottom = top + m.clientHeight;
      const was = item.getBoundingClientRect();
      if (was.top < top) m.scrollTop -= top - was.top;
      else if (was.bottom > bottom) m.scrollTop += was.bottom - bottom;
      const r = item.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) {
        out.push(`${label}: not drawn`);
        continue;
      }
      if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight)
        out.push(`${label}: outside the window (${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)})`);
      const points: [number, number][] = [
        [r.left + r.width / 2, r.top + r.height / 2],
        [r.left + 3, r.top + 3],
        [r.right - 3, r.top + 3],
        [r.left + 3, r.bottom - 3],
        [r.right - 3, r.bottom - 3],
      ];
      for (const [x, y] of points) {
        const hit = document.elementFromPoint(x, y);
        if (hit === null || !item.contains(hit)) {
          out.push(`${label}: ${name(hit)} at (${Math.round(x)},${Math.round(y)})`);
          break;
        }
      }
    }
    return out;
  });
}

/** Opens the menu of `trigger`, checks it is seen and has the focus, closes
 * it with Escape: the focus back on its button. */
async function check(page: Page, trigger: Locator, where: string) {
  await trigger.click();
  const menu = page.getByRole('menu');
  await expect(menu, where).toBeVisible();
  await expect(menu.getByRole('menuitem').first(), where).toBeFocused();
  expect(await unseen(menu), `${where}: the open menu is not seen`).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(menu, where).toHaveCount(0);
  await expect(trigger, where).toBeFocused();
}

async function view(page: Page, item: string) {
  const b = page.getByRole('button', { name: 'View' }).first();
  await b.click();
  await page.getByRole('menuitem', { name: item }).click();
  await expect(page.getByRole('menu')).toHaveCount(0);
}

async function split(page: Page, r: Res, how: 'Split right' | 'Split down', then: Res) {
  await head(page, r).getByRole('button', { name: how }).click();
  await expect(workspace(page).getByTestId('empty-pane')).toBeVisible();
  await open(page, then);
}

/** termA | a1 over termB | a2. */
async function grid(page: Page, size: { width: number; height: number }) {
  await setGlobalHooks(['panes']);
  await page.setViewportSize(size);
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.termA);
  await split(page, RES.termA, 'Split right', RES.a1);
  await split(page, RES.termA, 'Split down', RES.termB);
  await split(page, RES.a1, 'Split down', RES.a2);
  await expect(workspace(page).getByTestId('pane-head')).toHaveCount(4);
}

test.describe('every menu is seen, on top and inside the window', () => {
  test('a pane header’s More: each pane of a 2 × 2 grid, Comfortable and Compact', async ({ page }) => {
    await grid(page, { width: 1440, height: 900 });
    for (const style of ['Comfortable', 'Compact']) {
      await view(page, style);
      for (const r of [RES.termA, RES.a1, RES.termB, RES.a2])
        await check(page, more(page, r), `${style}, ${r.id}`);
    }
  });

  test('a browser without the Popover API: the menus come from a portal, still seen and on top', async ({ page }) => {
    // Safari before 17, Chrome before 114, Firefox before 125.
    await page.addInitScript(() => {
      delete (HTMLElement.prototype as { showPopover?: unknown }).showPopover;
    });
    await grid(page, { width: 1440, height: 900 });
    await more(page, RES.a1).click();
    await expect(page.getByRole('menu')).toHaveAttribute('data-layer', 'portal');
    await page.keyboard.press('Escape');
    for (const style of ['Comfortable', 'Compact']) {
      await view(page, style);
      for (const r of [RES.termA, RES.a1, RES.termB, RES.a2])
        await check(page, more(page, r), `no popover, ${style}, ${r.id}`);
    }
    await check(page, page.getByRole('button', { name: /^Workspace menu: / }).first(), 'no popover, the workspace entry');
    await check(page, page.getByRole('button', { name: 'View' }).first(), 'no popover, View');
  });

  test('a short window: the bottom row’s More stays inside it', async ({ page }) => {
    await grid(page, { width: 1280, height: 560 });
    for (const style of ['Comfortable', 'Compact']) {
      await view(page, style);
      for (const r of [RES.termB, RES.a2, RES.termA]) await check(page, more(page, r), `${style}, ${r.id}`);
    }
  });

  test('a narrow pane at the right, the leftmost pane, the empty pane, the workspace entry and the View menus', async ({ page }) => {
    await setGlobalHooks(['panes']);
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page, 'u1', '/workspaces');
    await open(page, RES.termA);
    await split(page, RES.termA, 'Split right', RES.a1);
    // a1 made narrow: the divider stepped right from the keyboard.
    const sep = workspace(page).getByRole('separator', { name: 'Resize panes' });
    await sep.focus();
    for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowRight');
    await expect(sep).toHaveAttribute('aria-valuenow', '75');
    await expect.poll(async () => (await boxOf(slot(page, RES.a1))).width).toBeLessThan(420);
    for (const style of ['Comfortable', 'Compact']) {
      await view(page, style);
      await check(page, more(page, RES.a1), `${style}, narrow rightmost`);
      await check(page, more(page, RES.termA), `${style}, leftmost`);
    }
    // The empty pane's More.
    await head(page, RES.termA).getByRole('button', { name: 'Split down' }).click();
    await expect(workspace(page).getByTestId('empty-pane')).toBeVisible();
    await check(page, workspace(page).getByRole('button', { name: 'More: Empty pane' }), 'the empty pane');
    // The workspace entry's menu and the View menu at the sidebar's foot.
    await check(page, page.getByRole('button', { name: /^Workspace menu: / }).first(), 'the workspace entry');
    await check(page, page.getByRole('button', { name: 'View' }).first(), 'View, the sidebar');
    // The sidebar hidden: the strip's View menu.
    await view(page, 'Hide sidebar');
    const strip = page.getByTestId('edge-bar');
    await expect(strip).toBeVisible();
    await check(page, strip.getByRole('button', { name: 'View' }), 'View, the strip');
    await view(page, 'Show sidebar');
  });

  test('a phone: the navigation and workspace menus, the pane’s More', async ({ page }) => {
    await setGlobalHooks(['panes']);
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page, 'u1', '/workspaces');
    await open(page, RES.termA);
    await split(page, RES.termA, 'Split right', RES.a1);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId('phone-bar')).toBeVisible();
    await check(page, page.getByRole('button', { name: 'Navigation' }), 'phone, navigation');
    await check(page, page.getByRole('button', { name: /^Workspace: / }), 'phone, workspaces');
    await check(page, workspace(page).getByTestId('pane-head').getByRole('button', { name: /^More:/ }), 'phone, the pane');
  });
});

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

test.describe('a menu over a hostile app (ADR-0015 §5.2)', () => {
  /** termA on the left, the hostile app a1 on the right, given the keys (no
   * cover of the focus guard's over it). */
  async function setup(page: Page) {
    await setGlobalHooks(['panes']);
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page, 'u1', '/workspaces');
    await open(page, RES.termA);
    await split(page, RES.termA, 'Split right', RES.a1);
    const app = await contentFrame(page, RES.a1);
    const conn = await resourceFrame(page, RES.a1);
    await activate(page, RES.a1);
    await page.waitForTimeout(SETTLE_MS + 100);
    await watchPointer(app);
    await watchPointer(conn);
    return { app, conn };
  }

  for (const layer of ['top', 'portal'] as const) {
    test(`[secure] choosing an item, or pressing outside to close the menu, reaches no frame; the menu gives no frame the keys (${layer})`, async ({ page }) => {
      if (layer === 'portal')
        await page.addInitScript(() => {
          delete (HTMLElement.prototype as { showPopover?: unknown }).showPopover;
        });
      const { app, conn } = await setup(page);
      const trigger = more(page, RES.a1);
      const s = await boxOf(slot(page, RES.a1));
      const over = (b: { x: number; y: number; width: number; height: number }) => {
        const x = b.x + b.width / 2;
        const y = b.y + b.height / 2;
        return x > s.x && x < s.x + s.width && y > s.y && y < s.y + s.height;
      };

      // Choosing an item that lies over the app's frame (Even sizes: the panes
      // are even already, so nothing moves and no settle follows the layout).
      await trigger.click();
      const menu = page.getByRole('menu');
      await expect(menu).toBeVisible();
      await expect(menu).toHaveAttribute('data-layer', layer);
      expect(await unseen(menu)).toEqual([]);
      const item = menu.getByRole('menuitem', { name: 'Even sizes' });
      const ib = await boxOf(item);
      expect(over(ib), 'the item lies over the app').toBe(true);
      expect(
        await page.evaluate(() => document.activeElement?.tagName),
        `${SECURE} the open menu gave a frame the keys`,
      ).not.toBe('IFRAME');
      await page.mouse.click(ib.x + ib.width / 2, ib.y + ib.height / 2);
      await expect(menu).toHaveCount(0);
      await expect(trigger).toBeFocused();
      await page.waitForTimeout(150);
      expect(await seen(app), `${SECURE} the app under the menu saw the item chosen`).toEqual([]);
      expect(await seen(conn), `${SECURE} the app's frame under the menu saw the item chosen`).toEqual([]);

      // An outside press over the app closes the menu, and is not the app's.
      await trigger.click();
      await expect(menu).toBeVisible();
      const mb = await boxOf(menu);
      const p = { x: s.x + s.width / 2, y: Math.max(mb.y + mb.height + 40, s.y + s.height * 0.75) };
      await page.mouse.click(p.x, p.y);
      await expect(menu).toHaveCount(0);
      // The frames' events come a moment after the press (another process);
      // read within the settle that follows the menu's closing.
      await page.waitForTimeout(150);
      expect(await seen(app), `${SECURE} the press that closed the menu reached the app`).toEqual([]);
      expect(await seen(conn), `${SECURE} the press that closed the menu reached the app's frame`).toEqual([]);
      expect(
        await page.evaluate(() => document.activeElement?.tagName),
        `${SECURE} closing the menu gave a frame the keys`,
      ).not.toBe('IFRAME');

      // Not vacuous: after the settle that same point is the app's.
      await page.waitForTimeout(SETTLE_MS + 200);
      await activate(page, RES.a1);
      await expect
        .poll(async () => {
          await page.mouse.click(p.x, p.y);
          return (await seen(app)).includes('pointerdown');
        })
        .toBe(true);
    });
  }

  test('a menu closes on an outside press and on a change of the panes’ rectangles', async ({ page }) => {
    await setup(page);
    const menu = page.getByRole('menu');
    // A press on the other pane's header (a drag's press): closed.
    await more(page, RES.a1).click();
    await expect(menu).toBeVisible();
    const n = await boxOf(head(page, RES.termA).getByTestId('pane-name'));
    await page.mouse.move(n.x + n.width / 2, n.y + n.height / 2);
    await page.mouse.down();
    await expect(menu).toHaveCount(0);
    await page.mouse.up();
    // The window resized: the panes' rectangles change, the menu closes.
    await more(page, RES.a1).click();
    await expect(menu).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(menu).toHaveCount(0);
  });
});
