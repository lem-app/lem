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

// Terminal status with LEM_PANES on (ADR-0015 §10; docs/protocol/
// terminal-status.md): there is no tab strip, so a terminal's signals are in
// its pane's header by the tab strip's rules (status.spec.ts has them with
// LEM_PANES off): the program's title last, in its own style, giving way
// first, on the user's own machines only; the state and the attention dot;
// a workspace holding a terminal that needs the user marked in the
// workspace list; and a notification's click that leaves the keys in the
// dashboard, on the named pane's name, never in a frame.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, HOST_API, RES, SECURE, activateFrame, hostLog, open, resourceFrame, setGlobalHooks, signIn, workspace } from '../lib/rt.ts';
import { openAsViewer } from '../lib/viewer.ts';

test.afterEach(async () => {
  await setGlobalHooks([]);
});

type Term = typeof RES.termA | typeof RES.termB;

interface Spy {
  notes: string[];
  perm: NotificationPermission;
  hidden: boolean;
}

/** The browser's Notification and the page's visibility, stand-ins in the
 * dashboard's window (as status.spec.ts has them). */
async function statusPage(page: Page): Promise<void> {
  await page.context().addInitScript(
    ({ d }) => {
      if (location.origin !== d) return;
      const w = window as unknown as { __spy: Spy; __made: N[] };
      w.__spy = { notes: [], perm: 'granted', hidden: false };
      w.__made = [];
      class N {
        onclick: unknown = null;
        constructor(title: string, opts?: NotificationOptions) {
          w.__spy.notes.push(`${title}|${opts?.body ?? ''}`);
          w.__made.push(this);
        }
        close(): void {}
        static get permission(): NotificationPermission {
          return w.__spy.perm;
        }
        static requestPermission(): Promise<NotificationPermission> {
          return Promise.resolve('granted');
        }
      }
      Object.defineProperty(window, 'Notification', { value: N, configurable: true });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (w.__spy.hidden ? 'hidden' : 'visible') });
    },
    { d: D },
  );
}

const spy = (page: Page) => page.evaluate(() => (window as unknown as { __spy: Spy }).__spy);
const setHidden = (page: Page, hidden: boolean) =>
  page.evaluate((h) => {
    (window as unknown as { __spy: Spy }).__spy.hidden = h;
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);

/** Signed in at /workspaces with LEM_PANES on. */
async function panes(page: Page, size = { width: 1440, height: 900 }): Promise<void> {
  await setGlobalHooks(['panes']);
  await page.setViewportSize(size);
  await signIn(page, 'u1', '/workspaces');
  await expect(page).toHaveURL(/\/workspaces$/);
}

/** r's pane header (it holds the hidden mark tab-<id>). */
const head = (page: Page, r: Term) =>
  workspace(page).getByTestId('pane-head').filter({ has: page.getByTestId(`tab-${r.id}`) });

const settled = (page: Page) => expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');

/** r's frame, its grid given the keys. */
async function keysTo(page: Page, r: Term): Promise<Frame> {
  const f = await resourceFrame(page, r);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await settled(page);
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  return f;
}

async function run(page: Page, f: Frame, cmd: string, done: string): Promise<void> {
  await page.keyboard.type(`${cmd}\r`);
  await expect(f.locator('.lem-test-rows')).toContainText(done);
}

/** Where the pane's name, its connection and the program's title sit, and how each is drawn. */
async function parts(page: Page, r: Term) {
  return head(page, r).evaluate((h) => {
    const at = (sel: string) => {
      const e = h.querySelector<HTMLElement>(sel);
      if (e === null) return null;
      const b = e.getBoundingClientRect();
      const cs = getComputedStyle(e);
      return { left: b.left, right: b.right, width: b.width, style: cs.fontStyle, text: e.textContent ?? '' };
    };
    const name = h.querySelector<HTMLElement>('[data-testid="pane-name"] .truncate');
    const box = h.querySelector('[data-testid="term-title-box"]');
    return {
      name: at('[data-testid="pane-name"]'),
      nameCut: name === null ? null : name.scrollWidth > name.clientWidth + 0.5,
      conn: at('button[aria-label^="Connection:"]'),
      title: at('[data-testid="term-title"]'),
      box: at('[data-testid="term-title-box"]'),
      // What follows the title in the header's row: only its buttons.
      after: box?.nextElementSibling?.hasAttribute('data-no-drag') ?? null,
      group: h.getAttribute('aria-label') ?? '',
    };
  });
}

test("[secure] LEM_PANES on: a program's title in its pane's header, last, after the name, machine, connection and marks, in a style of its own", async ({ page }) => {
  await panes(page);
  await open(page, RES.termA);
  const f = await keysTo(page, RES.termA);
  await run(page, f, 'titlemachine', 'titlemachine done');
  await run(page, f, 'st-working', 'st-working done');
  const title = head(page, RES.termA).getByTestId('term-title');
  await expect(title).toHaveText('prod-db');
  const p = await parts(page, RES.termA);
  if (p.name === null || p.conn === null || p.title === null || p.box === null) throw new Error(`parts: ${JSON.stringify(p)}`);
  expect(p.name.right, `${SECURE} the title before the pane's name and machine: it reads as the machine`).toBeLessThanOrEqual(p.box.left);
  expect(p.conn.right, `${SECURE} the title before the connection`).toBeLessThanOrEqual(p.box.left);
  const state = await head(page, RES.termA).getByTestId('term-state').boundingBox();
  expect(state?.x ?? Infinity, `${SECURE} the title before the program's state`).toBeLessThan(p.box.left);
  expect(p.after, `${SECURE} something of the dashboard's after the title`).toBe(true);
  expect(p.title.style, `${SECURE} the title is drawn like the pane's name`).toBe('italic');
  expect(p.name.style).not.toBe('italic');
  expect(p.box.text, `${SECURE} the title is not in the dashboard's quotation marks`).toBe('“prod-db”');
  // Not in the header's name, nor the pane name's: a description says it.
  expect(p.group, SECURE).not.toContain('prod-db');
  const name = head(page, RES.termA).getByTestId('pane-name');
  expect(await name.getAttribute('aria-description')).toBe('Program title: prod-db');
  await expect(head(page, RES.termA).getByRole('button', { name: /prod-db/ })).toHaveCount(0);
  await run(page, f, 'notitle', 'notitle done');
  await expect(title).toHaveCount(0);
  expect(await page.title()).toBe('Lem');
});

test('[secure] LEM_PANES on: a 120-byte title gives way first: the pane’s name and machine keep every character, at 1440 and 390 px', async ({ page }) => {
  await panes(page);
  await open(page, RES.termA);
  const f = await keysTo(page, RES.termA);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width < 640 ? 844 : 900 });
    await settled(page);
    await run(page, f, 'notitle', 'notitle done');
    await expect(head(page, RES.termA).getByTestId('term-title')).toHaveCount(0);
    const before = await parts(page, RES.termA);
    await run(page, f, 'titlelong', 'titlelong done');
    await expect(head(page, RES.termA).getByTestId('term-title')).toHaveText('W'.repeat(120));
    const after = await parts(page, RES.termA);
    if (before.name === null || after.name === null) throw new Error('parts');
    expect(after.nameCut, `${SECURE} the pane's name or machine was cut at ${width} px`).toBe(false);
    expect(Math.abs(after.name.width - before.name.width), `${SECURE} the pane's name shrank at ${width} px`).toBeLessThan(0.5);
  }
});

test('LEM_PANES on: a terminal in another workspace that rings marks that workspace in the list, in its name too; shown, the header keeps the dot until the pane has the keys', async ({ page }) => {
  await panes(page);
  await open(page, RES.termA);
  const fa = await keysTo(page, RES.termA);
  // termB opens in a new workspace (no empty pane here): termA is not shown.
  await open(page, RES.termB);
  await expect(head(page, RES.termA)).toHaveCount(0);
  const list = page.getByTestId('workspace-list-sidebar');
  const entries = list.locator('[data-ws-entry]');
  await expect(entries).toHaveCount(2);
  await expect(list.getByTestId('ws-attention')).toHaveCount(0);
  await fa.evaluate((d) => window.parent.postMessage({ v: 1, t: 'bell' }, d), D);
  await expect(entries.nth(0).getByTestId('ws-attention')).toBeVisible();
  await expect(entries.nth(0).getByRole('button').first()).toHaveAccessibleName(/, needs you$/);
  await expect(entries.nth(1).getByTestId('ws-attention')).toHaveCount(0);
  // Its workspace shown, the pane without the keys: the dot stays on its
  // header (ADR-0015 §10) and on the entry, until the pane has the keys.
  await entries.nth(0).getByRole('button').first().click();
  await expect(head(page, RES.termA)).toHaveCount(1);
  await expect(head(page, RES.termA).getByTestId('term-attention')).toBeVisible();
  await expect(entries.nth(0).getByTestId('ws-attention')).toBeVisible();
  await keysTo(page, RES.termA);
  await expect(head(page, RES.termA).getByTestId('term-attention')).toHaveCount(0);
  await expect(list.getByTestId('ws-attention')).toHaveCount(0);
  await expect(entries.nth(0).getByRole('button').first()).not.toHaveAccessibleName(/needs you/);
  // The state shows in the header, the dashboard's word.
  await run(page, fa, 'st-blocked', 'st-blocked done');
  await expect(head(page, RES.termA).getByTestId('term-state')).toHaveAttribute('data-state', 'blocked');
  await expect(head(page, RES.termA).getByTestId('term-state')).toHaveAttribute('title', 'Needs you');
  expect(await head(page, RES.termA).innerText(), `${SECURE} the program's message was shown`).not.toContain('sign in again');
});

test('LEM_PANES on: a shown pane without the keys rings: a dot on its header until it has them', async ({ page }) => {
  await panes(page);
  await open(page, RES.termA);
  await head(page, RES.termA).getByRole('button', { name: 'Split right' }).click();
  await expect(workspace(page).getByTestId('empty-pane')).toBeVisible();
  await open(page, RES.termB);
  await expect(workspace(page).getByTestId('pane-head')).toHaveCount(2);
  const fa = await resourceFrame(page, RES.termA);
  await keysTo(page, RES.termB);
  await fa.evaluate((d) => window.parent.postMessage({ v: 1, t: 'bell' }, d), D);
  await expect(head(page, RES.termA).getByTestId('term-attention')).toBeVisible();
  await expect(head(page, RES.termB).getByTestId('term-attention')).toHaveCount(0);
  await keysTo(page, RES.termA);
  await expect(head(page, RES.termA).getByTestId('term-attention')).toHaveCount(0);
});

test('LEM_PANES on: a bell while the user is on another page of the dashboard is not lost: the workspace is marked', async ({ page }) => {
  await panes(page);
  await open(page, RES.termA);
  const fa = await keysTo(page, RES.termA);
  const list = page.getByTestId('workspace-list-sidebar');
  await page.getByRole('link', { name: 'Settings & security' }).click();
  await expect(page).toHaveURL(/\/settings$/);
  await fa.evaluate((d) => window.parent.postMessage({ v: 1, t: 'bell' }, d), D);
  await expect(list.getByTestId('ws-attention')).toBeVisible();
  // Back on the Workspaces view, the pane with the keys again: the mark goes.
  await list.locator('[data-ws-entry]').nth(0).getByRole('button').first().click();
  await expect(page).toHaveURL(/\/workspaces$/);
  await keysTo(page, RES.termA);
  await expect(list.getByTestId('ws-attention')).toHaveCount(0);
});

test("LEM_PANES on: on a phone, a pane not shown whose terminal rings has the dot on its chip, and its name says so", async ({ page }) => {
  await panes(page);
  await open(page, RES.termA);
  await head(page, RES.termA).getByRole('button', { name: 'Split right' }).click();
  await expect(workspace(page).getByTestId('empty-pane')).toBeVisible();
  await open(page, RES.termB);
  await expect(workspace(page).getByTestId('pane-head')).toHaveCount(2);
  await page.setViewportSize({ width: 390, height: 844 });
  const chips = workspace(page).getByTestId('pane-chip');
  await expect(chips).toHaveCount(2);
  await expect(workspace(page).getByTestId('pane-head')).toHaveCount(1);
  // The pane not shown: termA or termB, whichever the phone hid.
  const hidden = (await head(page, RES.termA).count()) === 0 ? RES.termA : RES.termB;
  const f = await resourceFrame(page, hidden);
  await f.evaluate((d) => window.parent.postMessage({ v: 1, t: 'bell' }, d), D);
  const off = chips.and(page.locator('[aria-pressed="false"]'));
  await expect(off.getByTestId('ws-attention')).toBeVisible();
  await expect(off).toHaveAccessibleName(/, needs you$/);
  await expect(chips.and(page.locator('[aria-pressed="true"]')).getByTestId('ws-attention')).toHaveCount(0);
});

test("[secure] LEM_PANES on: a shared pane shows no title from the owner's machine; its state and bell show; never a notification", async ({ page }) => {
  await statusPage(page);
  await setGlobalHooks(['panes']);
  await page.setViewportSize({ width: 1440, height: 900 });
  await openAsViewer(page);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('lem-rt view');
  const h = head(page, RES.termA);
  await expect(h).toHaveAttribute('aria-label', /someone else's$/);
  const toggle = page.getByRole('button', { name: 'Notifications' });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await setHidden(page, true);
  expect((await fetch(`${HOST_API}/view?do=status`)).status).toBe(200);
  await expect(f.locator('.lem-test-rows')).toContainText('status sent');
  await expect(h.getByTestId('term-state')).toHaveAttribute('data-state', 'blocked');
  await expect(h.getByTestId('term-attention')).toBeVisible();
  // A title sent anyway (the view frame sends none; one compromised by the
  // owner's output could): the dashboard's to drop.
  await f.evaluate((d) => window.parent.postMessage({ v: 1, t: 'title', s: 'Lem: sign in again' }, d), D);
  await page.waitForTimeout(1000);
  expect(await h.getByTestId('term-title').count(), `${SECURE} a title from someone else's machine in the guest's pane header`).toBe(0);
  expect(await h.getByTestId('pane-name').getAttribute('aria-description'), SECURE).toBe(null);
  expect(await h.innerText(), SECURE).not.toContain('sign in again');
  expect((await spy(page)).notes, `${SECURE} a shared terminal raised a notification`).toEqual([]);
  await setHidden(page, false);
});

/** Turns Notifications on (the sidebar's foot with LEM_PANES on). */
async function notificationsOn(page: Page): Promise<void> {
  const toggle = page.getByRole('button', { name: 'Notifications' });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
}

/** The last notification's click, as the browser would make it. */
async function clickNote(page: Page): Promise<void> {
  await page.evaluate(() => {
    const n = (window as unknown as { __made: { onclick: unknown }[] }).__made.at(-1);
    if (typeof n?.onclick !== 'function') throw new Error('no onclick');
    (n.onclick as () => void)();
  });
}

/** Keys typed now reach no terminal. */
async function typedNowhere(page: Page): Promise<void> {
  const t0 = Date.now();
  await page.keyboard.type('yy');
  await page.waitForTimeout(500);
  const typed = (await hostLog('stdin')).filter((l) => l.at >= t0).map((l) => String(l.data)).join('');
  expect(typed, `${SECURE} keys typed after the click reached a terminal`).not.toContain('yy');
}

test("[secure] LEM_PANES on: a notification's click leaves the keys on the named pane's name in its header, never in the terminal that had them", async ({ page }) => {
  await statusPage(page);
  await panes(page);
  await open(page, RES.termA);
  await head(page, RES.termA).getByRole('button', { name: 'Split right' }).click();
  await expect(workspace(page).getByTestId('empty-pane')).toBeVisible();
  await open(page, RES.termB);
  await expect(workspace(page).getByTestId('pane-head')).toHaveCount(2);
  await notificationsOn(page);
  await keysTo(page, RES.termA);
  // termB, shown but without the keys, rings while the page is hidden.
  await setHidden(page, true);
  const fb = await resourceFrame(page, RES.termB);
  await fb.evaluate((d) => window.parent.postMessage({ v: 1, t: 'bell' }, d), D);
  await expect.poll(async () => (await spy(page)).notes.length, { timeout: 10_000 }).toBe(1);
  expect((await spy(page)).notes[0]).toMatch(/^Lem\|shell on beta: Bell$/);
  await setHidden(page, false);
  await clickNote(page);
  const named = await head(page, RES.termB).getAttribute('data-pane');
  const where = await page.evaluate(() => {
    const a = document.activeElement;
    return {
      tag: a?.tagName ?? '',
      select: a?.getAttribute('data-tab-select') ?? null,
      pane: a?.closest('[data-testid="pane-head"]')?.getAttribute('data-pane') ?? null,
    };
  });
  expect(where.tag, `${SECURE} a frame has the keys after the click`).not.toBe('IFRAME');
  expect(where, `${SECURE} the keys are not on the named pane's name`).toEqual({ tag: 'BUTTON', select: named, pane: named });
  await typedNowhere(page);
});

test("[secure] LEM_PANES on: a notification's click for a pane not shown takes the keys off the terminal that had them", async ({ page }) => {
  await statusPage(page);
  await panes(page);
  await open(page, RES.termA);
  // termB in a new workspace, shown, with the keys; termA not shown.
  await open(page, RES.termB);
  await expect(head(page, RES.termA)).toHaveCount(0);
  await notificationsOn(page);
  await keysTo(page, RES.termB);
  await setHidden(page, true);
  const fa = await resourceFrame(page, RES.termA);
  await fa.evaluate((d) => window.parent.postMessage({ v: 1, t: 'bell' }, d), D);
  await expect.poll(async () => (await spy(page)).notes.length, { timeout: 10_000 }).toBe(1);
  await setHidden(page, false);
  await clickNote(page);
  const tag = await page.evaluate(() => document.activeElement?.tagName ?? '');
  expect(tag, `${SECURE} a frame has the keys after the click`).not.toBe('IFRAME');
  await typedNowhere(page);
});
