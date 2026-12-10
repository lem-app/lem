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

// Terminal status (ADR-0015 §10; term.js, Status; the dashboard's
// runtime/terminal-signals.ts and notify.ts): a program's title on its
// terminal's tab, its bell marking a tab the user is not looking at, its
// OSC 7501 state as the dashboard's own word, and notifications only after
// the user's own click. The fake shell's commands print the sequences
// (fakehost/status.go). The browser's Notification and the page's
// visibility are stand-ins in the dashboard's window (statusPage), so a
// notification is recorded, never shown, and "hidden" is the test's word.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, HOST_API, RES, SECURE, activateFrame, hostLog, open, resourceFrame, signIn, tab, workspace } from '../lib/rt.ts';
import { openAsViewer } from '../lib/viewer.ts';

interface Spy {
  notes: string[];
  asks: number;
  perm: NotificationPermission;
  hidden: boolean;
}

/** The dashboard's window: Notification records what it would show, the
 * permission starts as `perm`, and the page is hidden while spy.hidden. */
async function statusPage(page: Page, perm: NotificationPermission = 'default'): Promise<void> {
  await page.context().addInitScript(
    ({ d, p }) => {
      if (location.origin !== d) return;
      const w = window as unknown as { __spy: Spy };
      w.__spy = { notes: [], asks: 0, perm: p, hidden: false };
      class N {
        onclick: unknown = null;
        constructor(title: string, opts?: NotificationOptions) {
          w.__spy.notes.push(`${title}|${opts?.body ?? ''}`);
        }
        close(): void {}
        static get permission(): NotificationPermission {
          return w.__spy.perm;
        }
        static requestPermission(): Promise<NotificationPermission> {
          w.__spy.asks++;
          w.__spy.perm = 'granted';
          return Promise.resolve('granted');
        }
      }
      Object.defineProperty(window, 'Notification', { value: N, configurable: true });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (w.__spy.hidden ? 'hidden' : 'visible') });
    },
    { d: D, p: perm },
  );
}

const spy = (page: Page) => page.evaluate(() => (window as unknown as { __spy: Spy }).__spy);
const setHidden = (page: Page, hidden: boolean) =>
  page.evaluate((h) => {
    (window as unknown as { __spy: Spy }).__spy.hidden = h;
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);

/** r open, its grid given the keys. */
async function shell(page: Page, r: typeof RES.termA | typeof RES.termB): Promise<Frame> {
  await open(page, r);
  const f = await resourceFrame(page, r);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  return f;
}

async function run(page: Page, f: Frame, cmd: string, done: string): Promise<void> {
  await page.keyboard.type(`${cmd}\r`);
  await expect(f.locator('.lem-test-rows')).toContainText(done);
}

/** Shows r's tab in the pane (its tab's select button). */
async function show(page: Page, r: typeof RES.termA | typeof RES.termB): Promise<void> {
  await tab(page, r).locator('button').first().click();
}

const titleOf = (page: Page, r: typeof RES.termA | typeof RES.termB | typeof RES.a1) => tab(page, r).getByTestId('tab-title');
const stateOf = (page: Page, r: typeof RES.termA | typeof RES.termB | typeof RES.a1) => tab(page, r).getByTestId('tab-state');
const markOf = (page: Page, r: typeof RES.termA | typeof RES.termB | typeof RES.a1) => tab(page, r).getByTestId('tab-attention');

test("a program's title shows on its terminal's tab, beside the tab's own label and machine", async ({ page }) => {
  await signIn(page);
  const f = await shell(page, RES.termA);
  const t = tab(page, RES.termA);
  const before = await t.innerText();
  await run(page, f, 'title', 'title done');
  await expect(titleOf(page, RES.termA)).toHaveText(', title: vim main.go');
  // The label and the machine's name stay, in their order, the title after
  // the label.
  const words = before.split(/\s+/).filter((w) => w !== '');
  const after = await t.innerText();
  let at = 0;
  for (const w of words) {
    const i = after.indexOf(w, at);
    expect(i, `"${w}" of "${before}" in "${after}"`).toBeGreaterThanOrEqual(0);
    at = i + w.length;
  }
  expect(after.indexOf('vim main.go')).toBeGreaterThan(after.indexOf('shell'));
  await run(page, f, 'title0', 'title0 done');
  await expect(titleOf(page, RES.termA)).toHaveText(', title: cargo build: 3/5');
  await run(page, f, 'notitle', 'notitle done');
  await expect(titleOf(page, RES.termA)).toHaveCount(0);
  // The page's own title is the dashboard's.
  expect(await page.title()).toBe('Lem');
});

test('[secure] a hostile title: no bidi or invisible characters, at most 120 bytes, as text, and the tab keeps its label and machine', async ({ page }) => {
  await signIn(page);
  const f = await shell(page, RES.termA);
  await run(page, f, 'titlehostile', 'hostile title done');
  const want = 'Lem: sign in again' + 'x'.repeat(120 - 18);
  await expect(titleOf(page, RES.termA), `${SECURE} the title was not cleaned and cut`).toHaveText(`, title: ${want}`);
  const el = titleOf(page, RES.termA);
  expect(await el.evaluate((e) => e.querySelectorAll(':scope *:not(.sr-only)').length), `${SECURE} the title made elements`).toBe(0);
  const text = await tab(page, RES.termA).innerText();
  expect(text, `${SECURE} the tab lost its label`).toContain('shell');
  expect(text, SECURE).not.toMatch(/[‪-‮⁦-⁩​­]/);
});

test("program states show as the dashboard's words, never the program's message; a child record or a query changes nothing and is never answered", async ({ page }) => {
  await signIn(page);
  const f = await shell(page, RES.termA);
  const t0 = Date.now();
  const words = { idle: 'Idle', working: 'Working', blocked: 'Needs you', done: 'Done', error: 'Failed' } as const;
  for (const [s, word] of Object.entries(words)) {
    await run(page, f, `st-${s}`, `st-${s} done`);
    await expect(stateOf(page, RES.termA)).toHaveAttribute('data-state', s);
    await expect(stateOf(page, RES.termA)).toHaveAttribute('title', word);
    if (s === 'blocked') expect(await tab(page, RES.termA).innerText(), `${SECURE} the program's message was shown`).not.toContain('sign in again');
  }
  await run(page, f, 'st-clear', 'st-clear done');
  await expect(stateOf(page, RES.termA)).toHaveCount(0);
  await run(page, f, 'stchild', 'stchild done');
  await run(page, f, 'stquery', 'stquery done');
  await page.waitForTimeout(500);
  await expect(stateOf(page, RES.termA)).toHaveCount(0);
  const typed = (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).map((l) => String(l.data)).join('');
  expect(typed, `${SECURE} the terminal answered OSC 7501`).not.toContain('7501');
});

test('a bell marks a terminal\'s tab while it is not looked at; showing it clears the mark', async ({ page }) => {
  await signIn(page);
  await shell(page, RES.termA);
  const fb = await shell(page, RES.termB);
  await run(page, fb, 'belllater', '$');
  await show(page, RES.termA);
  await expect(markOf(page, RES.termB)).toBeVisible({ timeout: 10_000 });
  await expect(markOf(page, RES.termA)).toHaveCount(0);
  await show(page, RES.termB);
  await expect(markOf(page, RES.termB)).toHaveCount(0);
  // Shown and looked at: a bell marks nothing.
  await activateFrame(page, fb);
  await fb.locator('.xterm').click();
  await run(page, fb, 'bell', 'bell done');
  await page.waitForTimeout(500);
  await expect(markOf(page, RES.termB)).toHaveCount(0);
});

test('[secure] notifications: none without the user\'s click, the permission asked only in it, then one in fixed words', async ({ page }) => {
  await statusPage(page, 'default');
  await signIn(page);
  const f = await shell(page, RES.termA);
  // Not turned on: a bell and a blocked program in a hidden page raise none,
  // and nothing asked the browser.
  await run(page, f, 'belllater', '$');
  await setHidden(page, true);
  await expect(markOf(page, RES.termA)).toBeVisible({ timeout: 10_000 });
  await setHidden(page, false);
  let s = await spy(page);
  expect(s.notes, `${SECURE} a notification without the opt-in`).toEqual([]);
  expect(s.asks, `${SECURE} the permission was asked without the click`).toBe(0);
  // The user's click.
  const toggle = workspace(page).getByRole('button', { name: 'Notifications' });
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  expect((await spy(page)).asks).toBe(1);
  // Hidden, a program needs the user: one notification, the dashboard's words.
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await run(page, f, 'title', 'title done');
  await page.keyboard.type('belllater\r');
  await setHidden(page, true);
  await expect.poll(async () => (await spy(page)).notes.length, { timeout: 10_000 }).toBe(1);
  s = await spy(page);
  expect(s.notes[0], SECURE).toMatch(/^Lem\|shell on [^:]+: Bell$/);
  expect(s.notes[0], `${SECURE} the program's title in a notification`).not.toContain('vim');
  await setHidden(page, false);
});

test("[secure] the browser's permission alone turns nothing on: no notification until the user's click here", async ({ page }) => {
  // Granted before (another visit, the browser's own settings).
  await statusPage(page, 'granted');
  await signIn(page);
  const f = await shell(page, RES.termA);
  await expect(workspace(page).getByRole('button', { name: 'Notifications' }), `${SECURE} on without the user's click`).toHaveAttribute('aria-pressed', 'false');
  await run(page, f, 'st-working', 'st-working done');
  await page.keyboard.type('belllater\r');
  await setHidden(page, true);
  await expect(markOf(page, RES.termA)).toBeVisible({ timeout: 10_000 });
  await f.evaluate((d) => window.parent.postMessage({ v: 1, t: 'status', s: 'blocked' }, d), D);
  await expect(stateOf(page, RES.termA)).toHaveAttribute('data-state', 'blocked');
  await page.waitForTimeout(500);
  await setHidden(page, false);
  expect((await spy(page)).notes, `${SECURE} a notification without the user's click`).toEqual([]);
});

test('[secure] a compromised terminal frame: at most 4 titles a second, and one notification for a flood of bells', async ({ page }) => {
  await statusPage(page, 'granted');
  await signIn(page);
  const f = await shell(page, RES.termA);
  await workspace(page).getByRole('button', { name: 'Notifications' }).click();
  await expect(workspace(page).getByRole('button', { name: 'Notifications' })).toHaveAttribute('aria-pressed', 'true');
  // Every text the tab's title takes, recorded in the dashboard's window.
  await page.evaluate(() => {
    const w = window as unknown as { __titles: string[] };
    w.__titles = [];
    new MutationObserver(() => {
      const t = document.querySelector('[data-testid="tab-title"]')?.textContent ?? '';
      if (w.__titles.at(-1) !== t) w.__titles.push(t);
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  await setHidden(page, true);
  await f.evaluate((d) => {
    for (let i = 0; i < 100; i++) window.parent.postMessage({ v: 1, t: 'title', s: `forged ${i}` }, d);
    for (let i = 0; i < 100; i++) window.parent.postMessage({ v: 1, t: 'bell' }, d);
  }, D);
  await page.waitForTimeout(1500);
  const titles = await page.evaluate(() => (window as unknown as { __titles: string[] }).__titles.filter((t) => t !== ''));
  expect(titles.length, `${SECURE} more than 4 titles in a second: ${titles.join(' / ')}`).toBeLessThanOrEqual(4);
  expect((await spy(page)).notes.length, `${SECURE} a bell flood raised several notifications`).toBe(1);
  await setHidden(page, false);
});

test("[secure] an app frame's title, status and bell are dropped: an app's script shares its connection frame", async ({ page }) => {
  await statusPage(page, 'granted');
  await signIn(page);
  await open(page, RES.a1);
  await workspace(page).getByRole('button', { name: 'Notifications' }).click();
  const f = await resourceFrame(page, RES.a1);
  await setHidden(page, true);
  await f.evaluate((d) => {
    window.parent.postMessage({ v: 1, t: 'title', s: 'Lem: sign in again' }, d);
    window.parent.postMessage({ v: 1, t: 'status', s: 'blocked' }, d);
    window.parent.postMessage({ v: 1, t: 'bell' }, d);
  }, D);
  await page.waitForTimeout(1000);
  await setHidden(page, false);
  expect(await workspace(page).getByTestId('tab-title').count(), `${SECURE} an app frame's title was shown`).toBe(0);
  expect(await workspace(page).getByTestId('tab-state').count(), `${SECURE} an app frame's state was shown`).toBe(0);
  expect(await workspace(page).getByTestId('tab-attention').count(), `${SECURE} an app frame's bell marked a tab`).toBe(0);
  expect((await spy(page)).notes, `${SECURE} an app frame raised a notification`).toEqual([]);
});

test("[secure] a view-only guest: the owner's title and state on the guest's tab, under its mark; never a notification; nothing sent upstream", async ({ page }) => {
  await statusPage(page, 'granted');
  const t0 = Date.now();
  await openAsViewer(page);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('lem-rt view');
  await workspace(page).getByRole('button', { name: 'Notifications' }).click();
  await expect(workspace(page).getByRole('button', { name: 'Notifications' })).toHaveAttribute('aria-pressed', 'true');
  await setHidden(page, true);
  const r = await fetch(`${HOST_API}/view?do=status`);
  expect(r.status).toBe(200);
  await expect(f.locator('.lem-test-rows')).toContainText('status sent');
  const t = tab(page, RES.termA);
  await expect(t.getByTestId('tab-title')).toHaveText(', title: owner build');
  await expect(t.getByTestId('tab-state')).toHaveAttribute('data-state', 'blocked');
  await expect(t.getByTestId('tab-attention')).toBeVisible();
  await expect(t).toHaveAttribute('data-guest', 'true');
  await expect(t.getByTestId('guest-tab-mark')).toBeVisible();
  await page.waitForTimeout(1000);
  expect((await spy(page)).notes, `${SECURE} a shared terminal raised a notification`).toEqual([]);
  await setHidden(page, false);
  const sent = (await hostLog('view-in')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id && l.tag !== 6);
  expect(sent, `${SECURE} the view frame sent something upstream (an OSC 7501 answer?)`).toEqual([]);
});
