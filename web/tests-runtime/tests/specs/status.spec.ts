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
import { D, HOST_API, RES, SECURE, activateFrame, closeConnections, hostLog, open, resourceFrame, signIn, tab, workspace } from '../lib/rt.ts';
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

/** Shows r's tab in the pane (its tab's select button). */
async function show(page: Page, r: typeof RES.termA | typeof RES.termB): Promise<void> {
  await tab(page, r).locator('button').first().click();
}

const titleOf = (page: Page, r: typeof RES.termA | typeof RES.termB | typeof RES.a1) => tab(page, r).getByTestId('term-title');
const stateOf = (page: Page, r: typeof RES.termA | typeof RES.termB | typeof RES.a1) => tab(page, r).getByTestId('term-state');
const markOf = (page: Page, r: typeof RES.termA | typeof RES.termB | typeof RES.a1) => tab(page, r).getByTestId('term-attention');

/** Where the tab's label, machine name and the program's title sit, and how
 * each is drawn. */
async function parts(page: Page, r: typeof RES.termA) {
  return tab(page, r).evaluate((t) => {
    const at = (id: string) => {
      const e = t.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      if (e === null) return null;
      const b = e.getBoundingClientRect();
      const cs = getComputedStyle(e);
      return {
        left: b.left,
        right: b.right,
        width: b.width,
        cut: e.scrollWidth > e.clientWidth + 0.5,
        style: cs.fontStyle,
        color: cs.color,
        text: e.textContent ?? '',
      };
    };
    return { label: at('strip-label'), machine: at('strip-machine'), title: at('term-title'), box: at('term-title-box') };
  });
}

test("[secure] a program's title: last on its tab, after the label and machine name, in a style of its own", async ({ page }) => {
  await signIn(page);
  const f = await shell(page, RES.termA);
  await run(page, f, 'titlemachine', 'titlemachine done');
  await expect(titleOf(page, RES.termA)).toHaveText('prod-db');
  const p = await parts(page, RES.termA);
  if (p.label === null || p.machine === null || p.title === null || p.box === null) throw new Error(`parts: ${JSON.stringify(p)}`);
  expect(p.label.right, `${SECURE} the title before the label`).toBeLessThanOrEqual(p.machine.left);
  expect(p.machine.right, `${SECURE} the title before the machine name: it reads as the machine`).toBeLessThanOrEqual(p.box.left);
  // Nothing of the dashboard's after it: it is the last item of the button.
  const last = await tab(page, RES.termA).locator('button').first().evaluate((b) => b.lastElementChild?.getAttribute('data-testid'));
  expect(last, `${SECURE} the title is not the last item`).toBe('term-title-box');
  expect(p.title.style, `${SECURE} the title is drawn like the machine name`).toBe('italic');
  expect(p.machine.style).not.toBe('italic');
  expect(p.box.text, `${SECURE} the title is not in the dashboard's quotation marks`).toBe('“prod-db”');
  // Not in the tab button's name; a description says it.
  const button = tab(page, RES.termA).locator('button').first();
  expect(await button.getAttribute('aria-description')).toBe('Program title: prod-db');
  await expect(tab(page, RES.termA).getByRole('button', { name: /prod-db/ })).toHaveCount(0);
  await run(page, f, 'title0', 'title0 done');
  await expect(titleOf(page, RES.termA)).toHaveText('cargo build: 3/5');
  await run(page, f, 'notitle', 'notitle done');
  await expect(titleOf(page, RES.termA)).toHaveCount(0);
  // The page's own title is the dashboard's.
  expect(await page.title()).toBe('Lem');
});

test('[secure] a 120-byte title gives way first: the label and machine name keep every character, at 1280 and 390 px', async ({ page }) => {
  await signIn(page);
  const f = await shell(page, RES.termA);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: width < 640 ? 844 : 800 });
    await run(page, f, 'notitle', 'notitle done');
    await expect(titleOf(page, RES.termA)).toHaveCount(0);
    const before = await parts(page, RES.termA);
    await run(page, f, 'titlelong', 'titlelong done');
    await expect(titleOf(page, RES.termA)).toHaveText('W'.repeat(120));
    const after = await parts(page, RES.termA);
    if (before.label === null || before.machine === null || after.label === null || after.machine === null) throw new Error('parts');
    expect(after.machine.cut, `${SECURE} the machine name was cut at ${width} px`).toBe(false);
    expect(after.label.cut, `${SECURE} the label was cut at ${width} px`).toBe(false);
    expect(Math.abs(after.machine.width - before.machine.width), `${SECURE} the machine name shrank at ${width} px`).toBeLessThan(0.5);
    expect(Math.abs(after.label.width - before.label.width), `${SECURE} the label shrank at ${width} px`).toBeLessThan(0.5);
  }
});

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
  const text = await tab(page, RES.termA).innerText();
  expect(text, `${SECURE} the tab lost its label`).toContain('shell');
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

test("[secure] a notification's click leaves the keys in the dashboard, on the named tab, never in the terminal that had them", async ({ page }) => {
  await statusPage(page, 'granted');
  await signIn(page);
  await shell(page, RES.termB);
  const fa = await shell(page, RES.termA);
  await workspace(page).getByRole('button', { name: 'Notifications' }).click();
  await expect(workspace(page).getByRole('button', { name: 'Notifications' })).toHaveAttribute('aria-pressed', 'true');
  await activateFrame(page, fa);
  await fa.locator('.xterm').click();
  // termB, not shown, rings while the page is hidden; termA has the keys.
  await setHidden(page, true);
  const fb = await resourceFrame(page, RES.termB);
  await fb.evaluate((d) => window.parent.postMessage({ v: 1, t: 'bell' }, d), D);
  await expect.poll(async () => (await spy(page)).notes.length, { timeout: 10_000 }).toBe(1);
  expect((await spy(page)).notes[0]).toMatch(/^Lem\|shell on [^:]+: Bell$/);
  await setHidden(page, false);
  const t0 = Date.now();
  await page.evaluate(() => {
    const n = (window as unknown as { __made: { onclick: unknown }[] }).__made.at(-1);
    if (typeof n?.onclick !== 'function') throw new Error('no onclick');
    (n.onclick as () => void)();
  });
  const named = await tab(page, RES.termB).getAttribute('data-tab');
  const where = await page.evaluate(() => {
    const a = document.activeElement;
    return { tag: a?.tagName ?? '', tab: a?.closest('[data-tab]')?.getAttribute('data-tab') ?? null };
  });
  expect(where.tag, `${SECURE} a frame has the keys after the click`).not.toBe('IFRAME');
  expect(where, `${SECURE} the keys are not on the named tab's own button`).toEqual({ tag: 'BUTTON', tab: named });
  // "y" typed now reaches no terminal.
  await page.keyboard.type('yy');
  await page.waitForTimeout(500);
  const typed = (await hostLog('stdin')).filter((l) => l.at >= t0).map((l) => String(l.data)).join('');
  expect(typed, `${SECURE} keys typed after the click reached a terminal`).not.toContain('yy');
});

test('[secure] a compromised terminal frame: at most 4 titles a second, the last one always lands, and one notification for a flood of bells', async ({ page }) => {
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
  await workspace(page).getByRole('button', { name: 'Notifications' }).click();
  await expect(workspace(page).getByRole('button', { name: 'Notifications' })).toHaveAttribute('aria-pressed', 'true');
  await setHidden(page, true);
  const r = await fetch(`${HOST_API}/view?do=status`);
  expect(r.status).toBe(200);
  await expect(f.locator('.lem-test-rows')).toContainText('status sent');
  const t = tab(page, RES.termA);
  await expect(t.getByTestId('term-state')).toHaveAttribute('data-state', 'blocked');
  await expect(t.getByTestId('term-attention')).toBeVisible();
  await expect(t).toHaveAttribute('data-guest', 'true');
  await expect(t.getByTestId('guest-tab-mark')).toBeVisible();
  // The view frame sends no title; one sent anyway (the frame compromised by
  // the owner's output) is the dashboard's to drop.
  await f.evaluate((d) => window.parent.postMessage({ v: 1, t: 'title', s: 'Lem: sign in again' }, d), D);
  await page.waitForTimeout(1000);
  expect(await t.getByTestId('term-title').count(), `${SECURE} a title from someone else's machine in the guest's chrome`).toBe(0);
  expect(await t.locator('button').first().getAttribute('aria-description'), SECURE).toBe(null);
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
