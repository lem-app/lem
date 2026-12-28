// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// An item counts as seen only if it is inside the window and its centre and corners hit-test
// to it, read from the page as it is: a Playwright click scrolls an overflow-hidden ancestor to
// bring an item into view, which would let a click on a clipped item pass.

import type { Frame, Locator, Page, Route } from '@playwright/test';
import { expect, framesApart, test } from '../lib/fixtures.ts';
import {
  accountItem,
  accountMenu,
  D,
  RES,
  U1,
  activate,
  contentFrame,
  go,
  held,
  holdable,
  menusSettled,
  open,
  resourceFrame,
  signIn,
  workspace,
  type Res,
  paneMenu,
  splitPane,
  paneName,
  choosePane,
  phoneMore,
  nameOn,
  hostLog,
  setGlobalHooks,
} from '../lib/rt.ts';
import { STORY, agent, terminal } from '../lib/agent.ts';

const SETTLE_MS = 300;

test.use(framesApart);

/** r's pane header (by resource: termA and termB are both "shell"). */
const head = (page: Page, r: Res) =>
  workspace(page).getByTestId('pane-head').filter({ has: page.getByTestId(`tab-${r.id}`) });
const more = (page: Page, r: Res) => paneName(page, r);
const slot = (page: Page, r: Res) => page.getByTestId(`slot-${r.id}`);

/** Without the Popover API the menus take their portal path. */
const noPopover = (page: Page) =>
  page.addInitScript(() => {
    delete (HTMLElement.prototype as { showPopover?: unknown }).showPopover;
  });

async function boxOf(l: Locator) {
  const b = await l.boundingBox();
  if (b === null) throw new Error('not drawn');
  return b;
}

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

/** The menu of each pane's name, the pane chosen first: only the chosen one's opens at a press. */
async function checkPanes(page: Page, panes: readonly Res[], where: string) {
  for (const r of panes) {
    await choosePane(page, r);
    await menusSettled(page);
    await check(page, more(page, r), `${where}, ${r.id}`);
  }
}

async function check(page: Page, trigger: Locator, where: string) {
  await menusSettled(page);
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
  // A choice or an on/off keeps the menu open; Focus and hiding the sidebar close it.
  if ((await page.getByRole('menu').count()) > 0) await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
}

async function split(page: Page, r: Res, how: 'Split right' | 'Split down', then: Res) {
  await splitPane(page, r, how);
  await open(page, then);
  // Back on the Workspace the panes are laid out again only once the view has measured its box
  // (0 px while hidden), which on a loaded runner came over a second later.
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
  test('the menu of a pane’s name: each pane of a 2 × 2 grid, Comfortable and Compact', async ({ page }) => {
    await grid(page, { width: 1440, height: 900 });
    for (const style of ['Comfortable', 'Compact']) {
      await view(page, style);
      await checkPanes(page, [RES.termA, RES.a1, RES.termB, RES.a2], style);
    }
  });

  test('a browser without the Popover API: the menus come from a portal, still seen and on top', async ({ page }) => {
    await noPopover(page);
    await grid(page, { width: 1440, height: 900 });
    await paneMenu(page, RES.a1);
    await expect(page.getByRole('menu')).toHaveAttribute('data-layer', 'portal');
    await page.keyboard.press('Escape');
    for (const style of ['Comfortable', 'Compact']) {
      await view(page, style);
      await checkPanes(page, [RES.termA, RES.a1, RES.termB, RES.a2], `no popover, ${style}`);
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

  test('a short window: the bottom row’s menus stay inside it', async ({ page }) => {
    await grid(page, { width: 1280, height: 560 });
    for (const style of ['Comfortable', 'Compact']) {
      await view(page, style);
      await checkPanes(page, [RES.termB, RES.a2, RES.termA], style);
    }
  });

  test('a narrow pane at the right, the leftmost pane, the workspace entry and the account menus', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page, 'u1', '/workspaces');
    await open(page, RES.termA);
    await split(page, RES.termA, 'Split right', RES.a1);
    const sep = workspace(page).getByRole('separator', { name: 'Resize panes' });
    await sep.focus();
    for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowRight');
    await expect(sep).toHaveAttribute('aria-valuenow', '75');
    await expect.poll(async () => (await boxOf(slot(page, RES.a1))).width).toBeLessThan(420);
    for (const style of ['Comfortable', 'Compact']) {
      await view(page, style);
      await checkPanes(page, [RES.a1, RES.termA], `${style}, narrow rightmost then leftmost`);
    }
    await check(page, page.getByRole('button', { name: /^Workspace menu: / }).first(), 'the workspace entry');
    await check(page, accountMenu(page), 'the account menu, the sidebar');
    await page.getByRole('button', { name: 'Hide sidebar' }).click();
    const strip = page.getByTestId('sidebar-rail');
    await expect(strip).toBeVisible();
    await check(page, strip.getByRole('button', { name: /^Account menu/ }), 'the account menu, the rail');
    await strip.getByRole('button', { name: 'Show sidebar' }).click();
  });

  test('a phone: the menu of the pane’s name, its workspaces and its Move', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page, 'u1', '/workspaces');
    await open(page, RES.termA);
    await split(page, RES.termA, 'Split right', RES.a1);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId('phone-back')).toBeVisible();
    await check(page, phoneMore(page), 'phone, the pane');
    // Move takes the menu's place; Back returns to its row.
    await menusSettled(page);
    await phoneMore(page).click();
    const menu = page.getByRole('menu');
    await menu.getByRole('menuitem', { name: 'Workspaces', exact: true }).click();
    await expect(menu).toHaveAccessibleName('Workspaces');
    expect(await unseen(menu), 'phone, Workspaces: the submenu is not seen').toEqual([]);
    await menu.getByRole('menuitem', { name: 'Back', exact: true }).click();
    await menu.getByRole('menuitem', { name: 'Move', exact: true }).click();
    await expect(menu).toHaveAccessibleName('Move');
    await expect(menu.getByRole('menuitem', { name: 'Move to new workspace' })).toBeVisible();
    expect(await unseen(menu), 'phone, Move: the submenu is not seen').toEqual([]);
    await menu.getByRole('menuitem', { name: 'Back', exact: true }).click();
    await expect(menu.getByRole('menuitem', { name: 'Move', exact: true })).toBeFocused();
  });
});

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

test.describe('a menu over a hostile app', () => {
  /** termA on the left, the hostile app a1 on the right, given the keys (no focus guard cover). */
  async function setup(page: Page) {
    await holdable(page);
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

  /** Read a moment after, as the frames' events come from another process, and within the
   * settle that follows a menu's closing. */
  async function untouched(page: Page, app: Frame, conn: Frame, what: string) {
    await page.waitForTimeout(150);
    expect(await seen(app), `${what} reached the app`).toEqual([]);
    expect(await seen(conn), `${what} reached the app's frame`).toEqual([]);
    expect(await page.evaluate(() => document.activeElement?.tagName), `${what} gave a frame the keys`).not.toBe(
      'IFRAME',
    );
  }

  for (const layer of ['top', 'portal'] as const) {
    test(`choosing an item, or pressing outside to close the menu, reaches no frame; the menu gives no frame the keys (${layer})`, async ({ page }) => {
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
        await menusSettled(page);
        await trigger.click();
        await expect(menu).toBeVisible();
        await expect(menu).toHaveAttribute('data-layer', layer);
        expect(await unseen(menu)).toEqual([]);
        await menu.getByRole('menuitem', { name: 'Move', exact: true }).click();
        const sub = page.getByRole('menu', { name: 'Move', exact: true });
        await expect(sub).toHaveAttribute('data-layer', layer);
        await expect(sub.getByRole('menuitem').first()).toBeFocused();
        expect(await unseen(sub), 'the open submenu is not seen').toEqual([]);
        const ib = await boxOf(sub.getByRole('menuitem', { name: 'Even sizes' }));
        expect(over(ib), 'the item lies over the app').toBe(true);
        expect(await page.evaluate(() => document.activeElement?.tagName), 'the open menu gave a frame the keys').not.toBe(
          'IFRAME',
        );
        return { x: ib.x + ib.width / 2, y: ib.y + ib.height / 2 };
      };

      let at = await evenSizes();
      await held(page, async () => {
        await page.mouse.click(at.x, at.y);
        await expect(menu).toHaveCount(0);
        await untouched(page, app, conn, 'choosing the item over it');
      });
      await expect(trigger).toBeFocused();

      // Chosen with a double click: its second press lands where the menu was.
      at = await evenSizes();
      await held(page, async () => {
        await page.mouse.dblclick(at.x, at.y);
        await expect(menu).toHaveCount(0);
        await untouched(page, app, conn, "a double click's second press on the item");
      });

      // An outside press over the app closes the menu, and a second press right after lands where
      // the closing uncovered: neither is the app's.
      await menusSettled(page);
      await trigger.click();
      await expect(menu).toBeVisible();
      const mb = await boxOf(menu);
      const p = { x: s.x + s.width / 2, y: Math.max(mb.y + mb.height + 40, s.y + s.height * 0.75) };
      await held(page, async () => {
        await page.mouse.click(p.x, p.y);
        await expect(menu).toHaveCount(0);
        await page.mouse.click(p.x, p.y);
        await untouched(page, app, conn, 'the press that closed the menu, or the next');
      });

      // Not vacuous: after the settle that same point is the app's.
      await menusSettled(page);
      await activate(page, RES.a1);
      await expect
        .poll(async () => {
          await page.mouse.click(p.x, p.y);
          return (await seen(app)).includes('pointerdown');
        })
        .toBe(true);
    });
  }

  test('a press on a header’s handle right after a menu closed gives its pane no keys; its buttons still work', async ({ page }) => {
    await setup(page);
    const menu = page.getByRole('menu');
    await more(page, RES.a1).click();
    await expect(menu).toHaveAccessibleName(nameOn(RES.a1));
    // A press on termA's handle within the settle: not a press on it.
    const n = await boxOf(head(page, RES.termA).getByTestId('pane-name'));
    await held(page, async () => {
      await page.keyboard.press('Escape');
      await page.mouse.click(n.x + n.width / 2, n.y + n.height / 2);
      await expect(menu).toHaveCount(0);
      await page.waitForTimeout(SETTLE_MS + 100);
      await expect(slot(page, RES.termA), "a press on a header within the menu's settle gave its pane the keys").not.toHaveAttribute(
        'data-keys',
        'true',
      );
    });
    // After it, the same press is the user's: termA gets the keys.
    await menusSettled(page);
    await expect(slot(page, RES.termA), "a press on a header within the menu's settle gave its pane the keys after it").not.toHaveAttribute(
      'data-keys',
      'true',
    );
    await page.mouse.click(n.x + n.width / 2, n.y + n.height / 2);
    await expect(slot(page, RES.termA)).toHaveAttribute('data-keys', 'true');
  });

  test('a menu opened from the keys during the settle takes the pointer, though its header does not', async ({ page }) => {
    await setup(page);
    const sep = workspace(page).getByRole('separator', { name: 'Resize panes' });
    await sep.focus();
    await held(page, async () => {
      // A change: the settle starts.
      await page.keyboard.press('ArrowRight');
      await expect(head(page, RES.a1)).toHaveAttribute('data-inert', 'true');
      await more(page, RES.a1).focus();
      await page.keyboard.press('ArrowDown');
      const menu = page.getByRole('menu');
      await expect(menu).toBeVisible();
      await expect(head(page, RES.a1)).toHaveAttribute('data-inert', 'true');
      expect(await unseen(menu), 'the menu, opened within the settle').toEqual([]);
      await page.keyboard.press('Escape');
    });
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
    await menusSettled(page);
    await more(page, RES.a1).click();
    await expect(menu).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(menu).toHaveCount(0);
  });
});

test.describe('Menus at /workspace, the old path', () => {
  test('pressing outside to close the menu over a hostile app, and the press right after, reach no frame', async ({ page }) => {
    await holdable(page);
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
    await paneMenu(page, RES.a1);
    await expect(menu).toBeVisible();
    expect(await unseen(menu)).toEqual([]);
    const mb = await boxOf(menu);
    const p = { x: s.x + s.width / 2, y: Math.max(mb.y + mb.height + 40, s.y + s.height * 0.75) };
    await held(page, async () => {
      await page.mouse.click(p.x, p.y);
      await expect(menu).toHaveCount(0);
      await page.mouse.click(p.x, p.y);
      await page.waitForTimeout(150);
      expect(await seen(app), 'the press that closed the menu, or the next, reached the app').toEqual([]);
      expect(await seen(conn), "the press that closed the menu, or the next, reached the app's frame").toEqual([]);
      expect(
        await page.evaluate(() => document.activeElement?.tagName),
        'the press that closed the menu, or the next, gave a frame the keys',
      ).not.toBe('IFRAME');
    });
    // Not vacuous: after the settle that same point is the app's.
    await menusSettled(page);
    await activate(page, RES.a1);
    await expect
      .poll(async () => {
        await page.mouse.click(p.x, p.y);
        return (await seen(app)).includes('pointerdown');
      })
      .toBe(true);
  });
});

// The fake CP serves no shares: these answers are the page's.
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

// A press on a control that gives a frame the keys only closes an open menu; one within the
// menu's settle does nothing.
test.describe('controls under a menu take no press within its settle', () => {
  const keysInFrame = (page: Page) => page.evaluate(() => document.activeElement?.tagName === 'IFRAME');

  test('the pane chips of a small window: a tap that closes a menu, or right after, shows no pane and gives no frame the keys', async ({ page }) => {
    await holdable(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page, 'u1', '/workspaces');
    await open(page, RES.termA);
    await split(page, RES.termA, 'Split right', RES.a1);
    // Too narrow for two panes beside the sidebar.
    await page.setViewportSize({ width: 800, height: 844 });
    const chip = page.getByTestId('pane-chip').filter({ hasText: RES.termA.label });
    await expect(chip).toHaveAttribute('aria-pressed', 'false');
    const cb = await boxOf(chip);
    const tap = { x: cb.x + cb.width / 2, y: cb.y + cb.height / 2 };
    const menu = page.getByRole('menu');
    for (const trigger of [phoneMore(page)]) {
      await page.waitForTimeout(SETTLE_MS + 100);
      // Where the menu does not cover the chip, the tap only closes it.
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
      await held(page, async () => {
        await page.keyboard.press('Escape');
        await page.mouse.click(tap.x, tap.y);
        await page.waitForTimeout(200);
        await expect(chip, "a tap on a chip within a menu's settle showed its pane").toHaveAttribute('aria-pressed', 'false');
        expect(await keysInFrame(page), "a tap on a chip within a menu's settle gave a frame the keys").toBe(false);
      });
    }
    // After the settle the same tap is the user's: the pane is shown.
    await menusSettled(page);
    await page.mouse.click(tap.x, tap.y);
    await expect(chip).toHaveAttribute('aria-pressed', 'true');
  });

  test('the empty pane’s list: a press that closes a menu, or right after, opens nothing and gives no frame the keys', async ({ page }) => {
    await holdable(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page, 'u1', '/workspaces');
    await open(page, RES.termA);
    await splitPane(page, RES.termA);
    const empty = workspace(page).getByTestId('empty-pane');
    await expect(empty).toBeVisible();
    const entry = empty.locator(`[data-resource="${RES.a1.id}"]`);
    await expect(entry).toBeVisible();
    const eb = await boxOf(entry);
    const at = { x: eb.x + 30, y: eb.y + eb.height / 2 };
    const trigger = page.getByRole('button', { name: /^Workspace menu: / }).first();
    const menu = page.getByRole('menu');
    await page.waitForTimeout(SETTLE_MS + 100);
    const nothingOpened = async (what: string) => {
      await page.waitForTimeout(400);
      await expect(slot(page, RES.a1), `${what} opened the resource`).toHaveCount(0);
      expect(await keysInFrame(page), `${what} gave a frame the keys`).toBe(false);
    };
    await trigger.click();
    await expect(menu).toBeVisible();
    await page.mouse.click(at.x, at.y);
    await expect(menu).toHaveCount(0);
    await nothingOpened("the press on the empty pane's list that closed a menu");
    await page.waitForTimeout(SETTLE_MS);
    // Right after it closed (Escape): where a double click's second lands.
    await trigger.click();
    await expect(menu).toBeVisible();
    await held(page, async () => {
      await page.keyboard.press('Escape');
      await page.mouse.click(at.x, at.y);
      await nothingOpened("a press on the empty pane's list within a menu's settle");
    });
    await expect(empty).toBeVisible();
    // After the settle the same press is the user's: a1 opens here.
    await menusSettled(page);
    await expect(slot(page, RES.a1), "a press on the empty pane's list within a menu's settle opened the resource after it").toHaveCount(0);
    await page.mouse.click(at.x, at.y);
    await expect(slot(page, RES.a1)).toHaveCount(1);
  });

  test('a header’s buttons take no press within the settle of the menu under its name', async ({ page }) => {
    await holdable(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page, 'u1', '/workspaces');
    await open(page, RES.termA);
    await split(page, RES.termA, 'Split right', RES.a1);
    await page.waitForTimeout(SETTLE_MS + 100);
    const heads = workspace(page).getByTestId('pane-head');
    const zoomed = head(page, RES.termA).getByRole('button', { name: 'Unzoom' });
    for (const name of ['Zoom', 'Close pane']) {
      await paneMenu(page, RES.termA);
      const b = await boxOf(head(page, RES.termA).getByRole('button', { name }));
      await held(page, async () => {
        await page.keyboard.press('Escape');
        await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
        await page.waitForTimeout(400);
        await expect(heads, `${name} within a menu's settle acted`).toHaveCount(2);
        await expect(zoomed).toHaveCount(0);
      });
    }
    await menusSettled(page);
    await expect(heads, "Zoom or Close within a menu's settle acted after it").toHaveCount(2);
    await head(page, RES.termA).getByRole('button', { name: 'Zoom' }).click();
    await expect(zoomed).toBeVisible();
    await expect(heads).toHaveCount(1);
  });

  test('Open in its own tab takes no press within the settle of the menu under the name', async ({ page, context }) => {
    await setGlobalHooks(['own-tab', 'lem-shell']);
    try {
      await holdable(page);
      await page.setViewportSize({ width: 1440, height: 900 });
      await signIn(page, 'u1', '/workspaces');
      await open(page, RES.termA);
      const out = head(page, RES.termA).getByRole('button', { name: 'Open in its own tab' });
      const b = await boxOf(out);
      const pages = context.pages().length;
      await paneMenu(page, RES.termA);
      await held(page, async () => {
        await page.keyboard.press('Escape');
        await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
        // wait-ok: that nothing happens has no event; the menu's clock is held meanwhile
        await page.waitForTimeout(400);
        expect(context.pages(), "a press within a menu's settle opened a tab").toHaveLength(pages);
      });
      await menusSettled(page);
      const opened = context.waitForEvent('page');
      await out.click();
      await (await opened).close();
    } finally {
      await setGlobalHooks([]);
    }
  });

  test('the control for the two views takes no press within a menu’s settle, and the program gets no key after it', async ({ page }) => {
    await agent.on();
    try {
      await agent.session();
      await agent.say(...STORY);
      await holdable(page);
      await page.setViewportSize({ width: 1440, height: 900 });
      await terminal(page);
      const view = (name: string) =>
        head(page, RES.termA).getByRole('group', { name: 'View' }).getByRole('button', { name, exact: true });
      const typed = async (t0: number) =>
        (await hostLog('stdin')).filter((l) => l.at >= t0).map((l) => String(l['data'])).join('');
      await view('Agent').click();
      await expect(view('Agent')).toHaveAttribute('aria-pressed', 'true');
      const b = await boxOf(view('Terminal'));
      const t0 = Date.now();
      await paneMenu(page, RES.termA);
      await held(page, async () => {
        await page.keyboard.press('Escape');
        await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
        // wait-ok: that nothing happens has no event; the menu's clock is held meanwhile
        await page.waitForTimeout(400);
        await expect(view('Terminal'), "a press within a menu's settle changed the view").toHaveAttribute('aria-pressed', 'false');
        expect(await keysInFrame(page), "a press within a menu's settle gave a frame the keys").toBe(false);
        await page.keyboard.type('zz');
      });
      await menusSettled(page);
      // The same press after it is the user's. What it types stands alone: nothing came before it.
      await view('Terminal').click();
      await expect(view('Terminal')).toHaveAttribute('aria-pressed', 'true');
      await page.keyboard.type('k');
      await expect.poll(() => typed(t0)).toBe('k');
    } finally {
      await agent.off();
    }
  });
});
