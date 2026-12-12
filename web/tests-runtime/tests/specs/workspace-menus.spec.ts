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

// The menus of the Workspaces view: a pane header's More, the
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

import type { Frame, Locator, Page, Route } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import {
  accountItem, accountMenu,
  D,
  RES,
  SECURE,
  U1,
  activate,
  contentFrame,
  go,
  open,
  resourceFrame,
  signIn,
  workspace,
  type Res,
} from '../lib/rt.ts';

const SETTLE_MS = 300;

/** r's pane header (by resource: termA and termB are both "shell"). */
const head = (page: Page, r: Res) =>
  workspace(page).getByTestId('pane-head').filter({ has: page.getByTestId(`tab-${r.id}`) });
const more = (page: Page, r: Res) => head(page, r).getByRole('button', { name: /^More:/ });
const slot = (page: Page, r: Res) => page.getByTestId(`slot-${r.id}`);

/** A browser without the Popover API (Safari before 17, Chrome before 114,
 * Firefox before 125): the menus' portal path. */
const noPopover = (page: Page) =>
  page.addInitScript(() => {
    delete (HTMLElement.prototype as { showPopover?: unknown }).showPopover;
  });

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
  await (await accountItem(page, item)).click();
  // A choice or an on/off keeps the menu open: closed here (Focus, hiding
  // the sidebar, closed it).
  if ((await page.getByRole('menu').count()) > 0) await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
}

async function split(page: Page, r: Res, how: 'Split right' | 'Split down', then: Res) {
  await head(page, r).getByRole('button', { name: how }).click();
  await expect(workspace(page).getByTestId('empty-pane')).toBeVisible();
  await open(page, then);
  // Opened from the machine's page: back on the Workspace its panes are
  // laid out again once the view has measured its box, which it had as
  // nothing while hidden (every slot 0 px, its padding aside). On a loaded
  // runner that came over a second later, after a test had measured a slot
  // (CI, WebKit). Laid out, and through the settle that follows.
  await expect
    .poll(async () => {
      const b = await slot(page, then).boundingBox();
      return b !== null && b.width > 40 && b.height > 40;
    })
    .toBe(true);
  await expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
}

/** termA | a1 over termB | a2. */
async function grid(page: Page, size: { width: number; height: number }) {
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
    await noPopover(page);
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
    await check(page, accountMenu(page), 'no popover, the account menu');
    // An item of the entry's menu is the menu's, not a press on the entry
    // (whose handle would hold the pointer, and the click with it).
    await page.getByRole('button', { name: /^Workspace menu: / }).first().click();
    await page.getByRole('menuitem', { name: 'Rename…' }).click();
    await expect(page.getByRole('dialog'), '[regression] Rename… in the workspace entry’s menu opened nothing').toBeVisible();
    await page.keyboard.press('Escape');
  });

  test('a short window: the bottom row’s More stays inside it', async ({ page }) => {
    await grid(page, { width: 1280, height: 560 });
    for (const style of ['Comfortable', 'Compact']) {
      await view(page, style);
      for (const r of [RES.termB, RES.a2, RES.termA]) await check(page, more(page, r), `${style}, ${r.id}`);
    }
  });

  test('a narrow pane at the right, the leftmost pane, the empty pane, the workspace entry and the account menus', async ({ page }) => {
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
    // The empty pane's More. Split takes no press within the menus' settle.
    await page.waitForTimeout(SETTLE_MS + 100);
    await head(page, RES.termA).getByRole('button', { name: 'Split down' }).click();
    await expect(workspace(page).getByTestId('empty-pane')).toBeVisible();
    await check(page, workspace(page).getByRole('button', { name: 'More: Empty pane' }), 'the empty pane');
    // The workspace entry's menu and the account menu at the sidebar's foot.
    await check(page, page.getByRole('button', { name: /^Workspace menu: / }).first(), 'the workspace entry');
    await check(page, accountMenu(page), 'the account menu, the sidebar');
    // The sidebar collapsed: the rail's account menu.
    await page.getByRole('button', { name: 'Hide sidebar' }).click();
    const strip = page.getByTestId('sidebar-rail');
    await expect(strip).toBeVisible();
    await check(page, strip.getByRole('button', { name: /^Account menu/ }), 'the account menu, the rail');
    await strip.getByRole('button', { name: 'Show sidebar' }).click();
  });

  test('a phone: the navigation and workspace menus, the pane’s More', async ({ page }) => {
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

  /** Nothing reached the app's frames, and no frame has the keys: read a
   * moment after (the frames' events come from another process), within
   * the settle that follows a menu's closing. */
  async function untouched(page: Page, app: Frame, conn: Frame, what: string) {
    await page.waitForTimeout(150);
    expect(await seen(app), `${SECURE} ${what} reached the app`).toEqual([]);
    expect(await seen(conn), `${SECURE} ${what} reached the app's frame`).toEqual([]);
    expect(await page.evaluate(() => document.activeElement?.tagName), `${SECURE} ${what} gave a frame the keys`).not.toBe(
      'IFRAME',
    );
  }

  for (const layer of ['top', 'portal'] as const) {
    test(`[secure] choosing an item, or pressing outside to close the menu, reaches no frame; the menu gives no frame the keys (${layer})`, async ({ page }) => {
      if (layer === 'portal') await noPopover(page);
      const { app, conn } = await setup(page);
      const trigger = more(page, RES.a1);
      const s = await boxOf(slot(page, RES.a1));
      const over = (b: { x: number; y: number; width: number; height: number }) => {
        const x = b.x + b.width / 2;
        const y = b.y + b.height / 2;
        return x > s.x && x < s.x + s.width && y > s.y && y < s.y + s.height;
      };
      const menu = page.getByRole('menu');
      // Even sizes: the panes are even already, so nothing moves and no
      // settle of the layout's follows; it lies over the app's frame.
      const evenSizes = async () => {
        await trigger.click();
        await expect(menu).toBeVisible();
        await expect(menu).toHaveAttribute('data-layer', layer);
        expect(await unseen(menu)).toEqual([]);
        const ib = await boxOf(menu.getByRole('menuitem', { name: 'Even sizes' }));
        expect(over(ib), 'the item lies over the app').toBe(true);
        expect(await page.evaluate(() => document.activeElement?.tagName), `${SECURE} the open menu gave a frame the keys`).not.toBe(
          'IFRAME',
        );
        return { x: ib.x + ib.width / 2, y: ib.y + ib.height / 2 };
      };

      // Chosen with a click.
      let at = await evenSizes();
      await page.mouse.click(at.x, at.y);
      await expect(menu).toHaveCount(0);
      await untouched(page, app, conn, 'choosing the item over it');
      await expect(trigger).toBeFocused();

      // Chosen with a double click: its second press lands where the menu was.
      at = await evenSizes();
      await page.mouse.dblclick(at.x, at.y);
      await expect(menu).toHaveCount(0);
      await untouched(page, app, conn, "a double click's second press on the item");

      // An outside press over the app closes the menu, and a second press
      // right after it lands where the menu's closing uncovered: neither is
      // the app's.
      await page.waitForTimeout(SETTLE_MS + 100);
      await trigger.click();
      await expect(menu).toBeVisible();
      const mb = await boxOf(menu);
      const p = { x: s.x + s.width / 2, y: Math.max(mb.y + mb.height + 40, s.y + s.height * 0.75) };
      await page.mouse.click(p.x, p.y);
      await expect(menu).toHaveCount(0);
      await page.mouse.click(p.x, p.y);
      await untouched(page, app, conn, 'the press that closed the menu, or the next');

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

  test('[secure] a press on a header’s handle right after a menu closed gives its pane no keys; its buttons still work', async ({ page }) => {
    await setup(page);
    const menu = page.getByRole('menu');
    // Another pane's More: one press closes this menu and opens that one.
    await more(page, RES.a1).click();
    await expect(menu).toHaveAccessibleName(`More: ${RES.a1.label}`);
    await more(page, RES.termA).click();
    await expect(menu).toHaveAccessibleName(`More: ${RES.termA.label}`);
    // A press on termA's handle within the settle: not a press on it.
    const n = await boxOf(head(page, RES.termA).getByTestId('pane-name'));
    await page.keyboard.press('Escape');
    await page.mouse.click(n.x + n.width / 2, n.y + n.height / 2);
    await expect(menu).toHaveCount(0);
    await page.waitForTimeout(SETTLE_MS + 100);
    await expect(slot(page, RES.termA), `${SECURE} a press on a header within the menu's settle gave its pane the keys`).not.toHaveAttribute(
      'data-keys',
      'true',
    );
    // After it, the same press is the user's: termA gets the keys.
    await page.mouse.click(n.x + n.width / 2, n.y + n.height / 2);
    await expect(slot(page, RES.termA)).toHaveAttribute('data-keys', 'true');
  });

  test('a menu opened from the keys during the settle takes the pointer, though its header does not', async ({ page }) => {
    await setup(page);
    // A change: the settle starts; a press held down in the dashboard (the
    // sidebar's blank) keeps it going.
    const sep = workspace(page).getByRole('separator', { name: 'Resize panes' });
    await sep.focus();
    await page.keyboard.press('ArrowRight');
    await page.mouse.move(120, 600);
    await page.mouse.down();
    await expect(head(page, RES.a1)).toHaveAttribute('data-inert', 'true');
    await more(page, RES.a1).focus();
    await page.keyboard.press('ArrowDown');
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    await expect(head(page, RES.a1)).toHaveAttribute('data-inert', 'true');
    expect(await unseen(menu), 'the menu, opened within the settle').toEqual([]);
    await page.keyboard.press('Escape');
    await page.mouse.up();
  });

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

test.describe('Menus at /workspace, the old path', () => {
  test('[secure] pressing outside to close the menu over a hostile app, and the press right after, reach no frame', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page, 'u1', '/workspace');
    await open(page, RES.a1);
    const app = await contentFrame(page, RES.a1);
    const conn = await resourceFrame(page, RES.a1);
    await activate(page, RES.a1);
    await page.waitForTimeout(SETTLE_MS + 100);
    await watchPointer(app);
    await watchPointer(conn);
    const s = await boxOf(slot(page, RES.a1));
    const menu = page.getByRole('menu');
    await workspace(page).getByRole('button', { name: `More: ${RES.a1.label}`, exact: true }).click();
    await expect(menu).toBeVisible();
    expect(await unseen(menu)).toEqual([]);
    const mb = await boxOf(menu);
    const p = { x: s.x + s.width / 2, y: Math.max(mb.y + mb.height + 40, s.y + s.height * 0.75) };
    await page.mouse.click(p.x, p.y);
    await expect(menu).toHaveCount(0);
    await page.mouse.click(p.x, p.y);
    await page.waitForTimeout(150);
    expect(await seen(app), `${SECURE} the press that closed the menu, or the next, reached the app`).toEqual([]);
    expect(await seen(conn), `${SECURE} the press that closed the menu, or the next, reached the app's frame`).toEqual([]);
    expect(
      await page.evaluate(() => document.activeElement?.tagName),
      `${SECURE} the press that closed the menu, or the next, gave a frame the keys`,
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
});

// A share of alpha's shell to Carol, active, and Carol connected: the Share
// dialog lists it with a More, and full screen shows her in the pill, whose
// menu stops it. The fake CP serves no shares: these answers are the page's.
const json = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const CAROL_SHARE = {
  id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9C4',
  machine_id: RES.termA.machine,
  machine_alias: 'alpha',
  resource: RES.termA.id,
  resource_label: RES.termA.label,
  role: 'terminal.viewer',
  state: 'active',
  lifetime: 7 * 86400,
  created_at: Date.now() - 7_200_000,
  invite_expires_at: Date.now() + 5 * 86_400_000,
  not_after: Date.now() + 6 * 86_400_000,
  owner_id: U1,
  owner_name: 'Ada',
  owner_provider: 'Google',
  grantee_id: 'u_carol',
  grantee_name: 'Carol Nguyen',
  grantee_email: 'carol@example.org',
  grantee_provider: 'Google',
};
async function sharedToCarol(page: Page): Promise<void> {
  await page.route(`${D}/v1/me`, async (r) => {
    const res = await r.fetch();
    if (!res.ok()) return r.fulfill({ response: res });
    return json(r, res.status(), { ...((await res.json()) as Record<string, unknown>), sharing: true });
  });
  await page.route(`${D}/v1/shares`, (r) => (r.request().method() === 'GET' ? json(r, 200, { shares: [CAROL_SHARE] }) : r.fallback()));
  await page.route(`${D}/v1/shared`, (r) => json(r, 200, { shares: [], invitations_total: 0 }));
  await page.route(`${D}/v1/machines/*/presence`, (r) =>
    json(r, 200, {
      online: true,
      attached_by: [
        { resource: RES.termA.id, user_id: U1, mode: 'control', name: 'Ada' },
        { resource: RES.termA.id, user_id: 'u_carol', mode: 'view', name: 'Carol Nguyen' },
      ],
    }),
  );
}

/** The open menu's place in the document: inside the open modal dialog or
 * the fullscreen element, if either holds its button. */
const hostOf = (menu: Locator) =>
  menu.evaluate((m) => ({
    inDialog: m.closest('dialog[open]') !== null,
    inFullscreen: document.fullscreenElement === null ? null : document.fullscreenElement.contains(m),
  }));

test.describe('menus in a modal dialog and in full screen', () => {
  for (const layer of ['top', 'portal'] as const) {
    test(`the Share dialog's row More and the full-screen pill's menu are seen and work (${layer})`, async ({ page }) => {
      if (layer === 'portal') await noPopover(page);
      await page.setViewportSize({ width: 1440, height: 900 });
      await sharedToCarol(page);
      await signIn(page, 'u1', '/workspaces');

      // The Share dialog (a modal <dialog>): its row's More.
      await go(page, `/machines/${RES.termA.machine}`);
      await page.getByRole('list', { name: 'Terminals' }).getByRole('button', { name: `More: ${RES.termA.label}` }).click();
      await page.getByRole('dialog', { name: RES.termA.label }).getByRole('button', { name: 'Share…' }).click();
      const d = page.getByRole('dialog', { name: `Share "${RES.termA.label}"` });
      await expect(d).toBeVisible();
      const rowMore = d.getByRole('button', { name: 'More: Carol Nguyen' });
      await rowMore.click();
      const menu = page.getByRole('menu');
      await expect(menu).toHaveAttribute('data-layer', layer);
      expect((await hostOf(menu)).inDialog, 'the menu is in the dialog').toBe(true);
      await page.keyboard.press('Escape');
      await expect(d, 'Escape closed the menu, not the dialog').toBeVisible();
      await check(page, rowMore, `${layer}, the Share dialog's row`);
      await page.keyboard.press('Escape');
      await expect(d).toHaveCount(0);

      // Full screen: the pill beside Exit, its menu.
      await open(page, RES.termA);
      await more(page, RES.termA).click();
      await page.getByRole('menuitem', { name: 'Full screen' }).click();
      const pill = page.getByTestId('presence-pill').getByRole('button');
      await expect(pill).toBeVisible();
      // Closed by its button, not Escape: Escape also leaves browser full
      // screen (WebKit), and the panes' change then closes the next menu.
      await page.waitForTimeout(SETTLE_MS + 200);
      await pill.click();
      await expect(menu).toHaveAttribute('data-layer', layer);
      expect((await hostOf(menu)).inFullscreen, 'the menu is in the fullscreen element, if there is one').not.toBe(false);
      await expect(menu.getByRole('menuitem').first()).toBeFocused();
      expect(await unseen(menu), `${layer}, the full-screen pill: the open menu is not seen`).toEqual([]);
      await expect(menu.getByRole('menuitem', { name: 'Stop sharing with Carol Nguyen' })).toBeVisible();
      await pill.click();
      await expect(menu).toHaveCount(0);
      await page.getByTestId('exit-full').click();
    });
  }
});

// Dashboard controls that give a frame the keys, where menus open: the
// phone bar's pane chips (under its menus) and the empty pane's list (under
// its More). A press while a menu is open only closes it; one within the
// menu's settle (a double click's second, a press right after) does nothing.
test.describe('controls under a menu take no press within its settle (§5.2)', () => {
  const keysInFrame = (page: Page) => page.evaluate(() => document.activeElement?.tagName === 'IFRAME');

  test('[secure] the phone bar’s pane chips: a tap that closes its menu, or right after, shows no pane and gives no frame the keys', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page, 'u1', '/workspaces');
    await open(page, RES.termA);
    await split(page, RES.termA, 'Split right', RES.a1);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId('phone-bar')).toBeVisible();
    const chip = page.getByTestId('pane-chip').filter({ hasText: RES.termA.label });
    await expect(chip).toHaveAttribute('aria-pressed', 'false');
    const cb = await boxOf(chip);
    const tap = { x: cb.x + cb.width / 2, y: cb.y + cb.height / 2 };
    const menu = page.getByRole('menu');
    for (const trigger of [page.getByRole('button', { name: /^Workspace: / }), page.getByRole('button', { name: 'Navigation' })]) {
      await page.waitForTimeout(SETTLE_MS + 100);
      // While the menu is open, where it does not cover the chip (the
      // Navigation menu does: its items go to other pages): the tap only
      // closes it.
      await trigger.click();
      await expect(menu).toBeVisible();
      if (await page.evaluate((p) => document.elementFromPoint(p.x, p.y)?.closest('[role="menu"]') === null, tap)) {
        await page.mouse.click(tap.x, tap.y);
        await expect(menu).toHaveCount(0);
      } else await page.keyboard.press('Escape');
      await page.waitForTimeout(SETTLE_MS + 100);
      // Right after it closed (Escape): where a double tap's second lands.
      await trigger.click();
      await expect(menu).toBeVisible();
      await page.keyboard.press('Escape');
      await page.mouse.click(tap.x, tap.y);
      await page.waitForTimeout(200);
      await expect(chip, `${SECURE} a tap on a chip within a menu's settle showed its pane`).toHaveAttribute('aria-pressed', 'false');
      expect(await keysInFrame(page), `${SECURE} a tap on a chip within a menu's settle gave a frame the keys`).toBe(false);
    }
    // After the settle the same tap is the user's: the pane is shown.
    await page.waitForTimeout(SETTLE_MS + 100);
    await page.mouse.click(tap.x, tap.y);
    await expect(chip).toHaveAttribute('aria-pressed', 'true');
  });

  test('[secure] the empty pane’s list: a press that closes its More, or right after, opens nothing and gives no frame the keys', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page, 'u1', '/workspaces');
    await open(page, RES.termA);
    await head(page, RES.termA).getByRole('button', { name: 'Split right' }).click();
    const empty = workspace(page).getByTestId('empty-pane');
    await expect(empty).toBeVisible();
    const entry = empty.locator(`[data-resource="${RES.a1.id}"]`);
    await expect(entry).toBeVisible();
    const eb = await boxOf(entry);
    const at = { x: eb.x + 30, y: eb.y + eb.height / 2 };
    const trigger = workspace(page).getByRole('button', { name: 'More: Empty pane' });
    const menu = page.getByRole('menu');
    await page.waitForTimeout(SETTLE_MS + 100);
    const nothingOpened = async (what: string) => {
      await page.waitForTimeout(400);
      await expect(slot(page, RES.a1), `${SECURE} ${what} opened the resource`).toHaveCount(0);
      expect(await keysInFrame(page), `${SECURE} ${what} gave a frame the keys`).toBe(false);
    };
    // While the menu is open: the press only closes it.
    await trigger.click();
    await expect(menu).toBeVisible();
    await page.mouse.click(at.x, at.y);
    await expect(menu).toHaveCount(0);
    await nothingOpened("the press on the empty pane's list that closed its More");
    await page.waitForTimeout(SETTLE_MS);
    // Right after it closed (Escape): where a double click's second lands.
    await trigger.click();
    await expect(menu).toBeVisible();
    await page.keyboard.press('Escape');
    await page.mouse.click(at.x, at.y);
    await nothingOpened("a press on the empty pane's list within a menu's settle");
    await expect(empty).toBeVisible();
    // After the settle the same press is the user's: a1 opens here.
    await page.mouse.click(at.x, at.y);
    await expect(slot(page, RES.a1)).toHaveCount(1);
  });

  test('a header’s Split and Zoom take no press within a menu’s settle', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page, 'u1', '/workspaces');
    await open(page, RES.termA);
    await split(page, RES.termA, 'Split right', RES.a1);
    await page.waitForTimeout(SETTLE_MS + 100);
    const heads = workspace(page).getByTestId('pane-head');
    for (const name of ['Split down', 'Zoom']) {
      const b = await boxOf(head(page, RES.termA).getByRole('button', { name }));
      await more(page, RES.a1).click();
      await expect(page.getByRole('menu')).toBeVisible();
      await page.keyboard.press('Escape');
      await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
      await page.waitForTimeout(400);
      await expect(heads, `${name} within a menu's settle acted`).toHaveCount(2);
      await expect(workspace(page).getByTestId('empty-pane')).toHaveCount(0);
    }
    // After the settle Split acts.
    await page.waitForTimeout(SETTLE_MS + 100);
    await head(page, RES.termA).getByRole('button', { name: 'Split down' }).click();
    await expect(workspace(page).getByTestId('empty-pane')).toBeVisible();
  });
});
