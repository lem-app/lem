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
// runtime/terminal-signals.ts and notify.ts): a program's title in its
// terminal's pane header, its bell marking a pane the user is not looking
// at, its OSC 7501 state as the dashboard's own word, and notifications only
// after the user's own click. The title's place and room in the header, and
// a notification's click, are status-panes.spec.ts's. The fake shell's
// commands print the sequences (fakehost/status.go). The browser's
// Notification and the page's visibility are stand-ins in the dashboard's
// window (statusPage), so a notification is recorded, never shown, and
// "hidden" is the test's word.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, HOST_API, RES, SECURE, activateFrame, closeConnections, hostLog, notificationsOn, notificationsSwitch, open, resourceFrame, signIn, tab, workspace } from '../lib/rt.ts';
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
      const w = window as unknown as { __spy: Spy; __made: N[] };
      w.__spy = { notes: [], asks: 0, perm: p, hidden: false };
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

/** r's pane header (it holds the hidden mark tab-<id>): where its signals show. */
const head = (page: Page, r: typeof RES.termA | typeof RES.termB | typeof RES.a1) =>
  workspace(page).getByTestId('pane-head').filter({ has: page.getByTestId(`tab-${r.id}`) });

const titleOf = (page: Page, r: typeof RES.termA | typeof RES.termB | typeof RES.a1) => head(page, r).getByTestId('term-title');
const stateOf = (page: Page, r: typeof RES.termA | typeof RES.termB | typeof RES.a1) => head(page, r).getByTestId('term-state');
const markOf = (page: Page, r: typeof RES.termA | typeof RES.termB | typeof RES.a1) => head(page, r).getByTestId('term-attention');

test('[secure] a hostile title: no bidi, invisible, filler or pictograph character, at most 120 bytes, as text in <bdi>', async ({ page }) => {
  await signIn(page);
  const f = await shell(page, RES.termA);
  await run(page, f, 'titlehostile', 'hostile title done');
  // The frame cuts at 120 bytes with the filler, the blank, the emoji, and
  // the quotes and bar (18 bytes) in; the dashboard then drops them.
  const want = 'Lem: sign in again' + 'x'.repeat(120 - 18 - 18);
  await expect(titleOf(page, RES.termA), `${SECURE} the title was not cleaned and cut`).toHaveText(want);
  const el = titleOf(page, RES.termA);
  expect(await el.evaluate((e) => e.tagName)).toBe('BDI');
  expect(await el.evaluate((e) => e.children.length), `${SECURE} the title made elements`).toBe(0);
  const text = await head(page, RES.termA).innerText();
  expect(text, `${SECURE} the pane lost its label`).toContain('shell');
  // Only the dashboard's own quotes around the title, and no bar of the
  // title's own.
  expect(await el.innerText(), `${SECURE} the title drew quotes or a bar like the dashboard's`).not.toMatch(/[“”ǀ]/u);
  expect(text, SECURE).not.toMatch(/[‪-‮⁦-⁩​­ㅤ⠀\u{1f7e2}]/u);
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
    if (s === 'blocked') expect(await head(page, RES.termA).innerText(), `${SECURE} the program's message was shown`).not.toContain('sign in again');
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

test("a program's bell marks its terminal while it is not looked at; looking at it clears the mark", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await shell(page, RES.termA);
  // termB in a workspace of its own (no empty pane here).
  const fb = await shell(page, RES.termB);
  const entries = page.getByTestId('workspace-list-sidebar').locator('[data-ws-entry]');
  await expect(entries).toHaveCount(2);
  await run(page, fb, 'belllater', '$');
  await entries.nth(0).getByRole('button').first().click();
  await expect(entries.nth(1).getByTestId('ws-attention')).toBeVisible({ timeout: 10_000 });
  await expect(entries.nth(0).getByTestId('ws-attention')).toHaveCount(0);
  await expect(markOf(page, RES.termA)).toHaveCount(0);
  // Shown, the mark stays until its pane has the keys.
  await entries.nth(1).getByRole('button').first().click();
  await expect(markOf(page, RES.termB)).toBeVisible();
  await activateFrame(page, fb);
  await fb.locator('.xterm').click();
  await expect(markOf(page, RES.termB)).toHaveCount(0);
  await expect(entries.getByTestId('ws-attention')).toHaveCount(0);
  // Shown and looked at: a bell marks nothing.
  await run(page, fb, 'bell', 'bell done');
  await page.waitForTimeout(500);
  await expect(markOf(page, RES.termB)).toHaveCount(0);
  await expect(entries.getByTestId('ws-attention')).toHaveCount(0);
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
  const toggle = await notificationsSwitch(page);
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  expect((await spy(page)).asks).toBe(1);
  await page.keyboard.press('Escape');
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
  await expect(await notificationsSwitch(page), `${SECURE} on without the user's click`).toHaveAttribute('aria-checked', 'false');
  await page.keyboard.press('Escape');
  // The dialog gave the focus back to the account menu: the terminal again.
  await activateFrame(page, f);
  await f.locator('.xterm').click();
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

test('[secure] a compromised terminal frame: at most 4 titles a second, the last one always lands, and one notification for a flood of bells', async ({ page }) => {
  await statusPage(page, 'granted');
  await signIn(page);
  const f = await shell(page, RES.termA);
  await notificationsOn(page);
  // Every text the tab's title takes, recorded in the dashboard's window.
  await page.evaluate(() => {
    const w = window as unknown as { __titles: string[] };
    w.__titles = [];
    new MutationObserver(() => {
      const t = document.querySelector('[data-testid="term-title"]')?.textContent ?? '';
      if (w.__titles.at(-1) !== t) w.__titles.push(t);
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  await setHidden(page, true);
  await f.evaluate((d) => {
    for (let i = 0; i < 100; i++) window.parent.postMessage({ v: 1, t: 'title', s: `forged ${i}` }, d);
    for (let i = 0; i < 100; i++) window.parent.postMessage({ v: 1, t: 'bell' }, d);
  }, D);
  await page.waitForTimeout(800);
  let titles = await page.evaluate(() => (window as unknown as { __titles: string[] }).__titles.filter((t) => t !== ''));
  expect(titles.length, `${SECURE} more than 4 titles in a second: ${titles.join(' / ')}`).toBeLessThanOrEqual(4);
  // Past the second, the newest: the program's last word, not a stale one.
  await expect(titleOf(page, RES.termA), `${SECURE} the last title was dropped`).toHaveText('forged 99', { timeout: 3_000 });
  titles = await page.evaluate(() => (window as unknown as { __titles: string[] }).__titles.filter((t) => t !== ''));
  expect(titles.length, `${SECURE} more than 5 titles in two seconds: ${titles.join(' / ')}`).toBeLessThanOrEqual(5);
  expect((await spy(page)).notes.length, `${SECURE} a bell flood raised several notifications`).toBe(1);
  await setHidden(page, false);
});

test("[secure] an app frame's title, status and bell are dropped: an app's script shares its connection frame", async ({ page }) => {
  await statusPage(page, 'granted');
  await signIn(page);
  await open(page, RES.a1);
  await notificationsOn(page);
  const f = await resourceFrame(page, RES.a1);
  await setHidden(page, true);
  await f.evaluate((d) => {
    window.parent.postMessage({ v: 1, t: 'title', s: 'Lem: sign in again' }, d);
    window.parent.postMessage({ v: 1, t: 'status', s: 'blocked' }, d);
    window.parent.postMessage({ v: 1, t: 'bell' }, d);
  }, D);
  await page.waitForTimeout(1000);
  await setHidden(page, false);
  expect(await workspace(page).getByTestId('term-title').count(), `${SECURE} an app frame's title was shown`).toBe(0);
  expect(await workspace(page).getByTestId('term-state').count(), `${SECURE} an app frame's state was shown`).toBe(0);
  expect(await workspace(page).getByTestId('term-attention').count(), `${SECURE} an app frame's bell marked a tab`).toBe(0);
  expect((await spy(page)).notes, `${SECURE} an app frame raised a notification`).toEqual([]);
});

// The dashboard clears a tab's title and state while its connection is not
// open (the guest test below plants that). The program is still where it
// was, so the frame tells the latest of each once more on the new
// attachment: a "Needs you" is not lost to a blip, and no earlier title
// comes back (the verification of d63838e8, 3).
test('a connection that drops and comes back shows the latest title and state again', async ({ page }) => {
  await signIn(page);
  const f = await shell(page, RES.termA);
  // OSC 0 sets it as OSC 2 does.
  await run(page, f, 'title0', 'title0 done');
  await expect(titleOf(page, RES.termA)).toHaveText('cargo build: 3/5');
  await run(page, f, 'title', 'title done');
  await run(page, f, 'titlemachine', 'titlemachine done');
  await run(page, f, 'st-blocked', 'st-blocked done');
  await expect(titleOf(page, RES.termA)).toHaveText('prod-db');
  await expect(stateOf(page, RES.termA)).toHaveAttribute('data-state', 'blocked');
  const t0 = Date.now();
  await closeConnections(page);
  await expect
    .poll(async () => (await hostLog('syn')).filter((l) => l.at >= t0 && l.resource === RES.termA.id).length, {
      message: 'a new stream after the close',
      timeout: 15_000,
    })
    .toBeGreaterThan(0);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  await expect(stateOf(page, RES.termA), 'the state after the reconnect').toHaveAttribute('data-state', 'blocked');
  await expect(titleOf(page, RES.termA), 'the latest title after the reconnect').toHaveText('prod-db');
});

test("[secure] a view-only guest: no title from the owner's machine; its state and bell under the guest mark, cleared when the view ends; never a notification; nothing sent upstream", async ({ page }) => {
  await statusPage(page, 'granted');
  const t0 = Date.now();
  await openAsViewer(page);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('lem-rt view');
  await notificationsOn(page);
  await setHidden(page, true);
  const r = await fetch(`${HOST_API}/view?do=status`);
  expect(r.status).toBe(200);
  await expect(f.locator('.lem-test-rows')).toContainText('status sent');
  const t = head(page, RES.termA);
  await expect(t.getByTestId('term-state')).toHaveAttribute('data-state', 'blocked');
  await expect(t.getByTestId('term-attention')).toBeVisible();
  // Under the guest mark: the pane is someone else's.
  await expect(t).toHaveAttribute('aria-label', /someone else's$/);
  await expect(t.getByTestId('guest-marker'), `${SECURE} the guest's pane shows no guest mark`).toBeVisible();
  // The view frame sends no title; one sent anyway (the frame compromised by
  // the owner's output) is the dashboard's to drop.
  await f.evaluate((d) => window.parent.postMessage({ v: 1, t: 'title', s: 'Lem: sign in again' }, d), D);
  await page.waitForTimeout(1000);
  expect(await t.getByTestId('term-title').count(), `${SECURE} a title from someone else's machine in the guest's chrome`).toBe(0);
  expect(await t.getByTestId('pane-name').getAttribute('aria-description'), SECURE).toBe(null);
  expect((await spy(page)).notes, `${SECURE} a shared terminal raised a notification`).toEqual([]);
  await setHidden(page, false);
  const sent = (await hostLog('view-in')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id && l.tag !== 6);
  expect(sent, `${SECURE} the view frame sent something upstream (an OSC 7501 answer?)`).toEqual([]);
  // The view ends: what the owner's program said goes with it.
  expect((await fetch(`${HOST_API}/view?do=end`)).status).toBe(200);
  await expect(f.locator('.lem-test-rows')).toContainText('[session ended]');
  await expect(t.getByTestId('term-state'), `${SECURE} a state outlived the view`).toHaveCount(0);
  await expect(t.getByTestId('term-attention'), `${SECURE} a mark outlived the view`).toHaveCount(0);
});
