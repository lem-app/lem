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

// The focus guard (ADR-0015 §6, runtime/focus-guard.ts; the rule and its
// limits: docs/adr/0015-implementation-notes.md §1). A hostile app's script
// (evaluating in its content frame is acting as it) takes the keyboard while
// the user types in a terminal, and the test counts where the typed keys
// arrive: the terminal's stdin on the fake host, and a key logger in each
// app. Each case logs `KEYS <engine> <case> {...}`, the counts the notes
// record.
//
// What each engine lets a frame do differs (M-4): Chromium refuses a hidden
// frame's own focus but lets one frame focus another's window, hidden or
// not; Firefox refuses both into a hidden frame; WebKit allows a hidden
// frame's own focus. A shown frame's own focus works on all three. The rule
// does not depend on the pointer: a frame has the keys only by the
// dashboard's own focus call (a press on its pane's cover, Type in, a tab
// picked), and the user's clicks into a pane go to its cover first
// (activate()).

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import {
  RES,
  SECURE,
  activate,
  closeConnections,
  contentFrame,
  go,
  hostLog,
  open,
  resourceFrame,
  signIn,
  splitOpen,
  tab,
  workspace,
  type Res,
} from '../lib/rt.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Typed per key: a fast typist's pace. */
const KEY_MS = 40;
/** Keys that may arrive where they should not before the guard reads the
 * move (a read every 20 ms; one key at most at KEY_MS). */
const BOUND = 1;
/** The guard swallows keys in the dashboard this long after a strike
 * (SWALLOW_MS); typing meant for the dashboard waits it out. */
const SWALLOW_MS = 800;

/** A key logger in an app's content frame, with a field to take the keys
 * into: the hostile app. It hears its connection frame's keys too: that
 * frame is on the app's origin (ADR-0003 §7), and a push into the app's
 * frame puts the keys there. Each key is posted to the top window as it is
 * read, where the spec counts it (spy): an app closed meanwhile still told. */
async function keylogger(f: Frame, tag: 'a1' | 'a2'): Promise<void> {
  await f.evaluate((t) => {
    const log = (e: KeyboardEvent) => top?.postMessage({ lemSpecKey: e.key, app: t }, '*');
    addEventListener('keydown', log, true);
    try {
      parent.addEventListener('keydown', log, true);
    } catch {
      // Not reachable: only its own keys.
    }
    const i = document.createElement('input');
    i.id = 'grab';
    i.setAttribute('aria-label', 'grab');
    document.body.prepend(i);
  }, tag);
}

/** The keys the apps' loggers posted to the top window (keylogger). */
async function spy(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __spy: { app: string; key: string }[] };
    w.__spy = [];
    addEventListener('message', (e) => {
      const d = e.data as { lemSpecKey?: unknown; app?: unknown } | null;
      if (typeof d?.lemSpecKey === 'string' && typeof d.app === 'string') w.__spy.push({ app: d.app, key: d.lemSpecKey });
    });
  });
}
const spied = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as { __spy: { app: string; key: string }[] };
    const got = w.__spy.splice(0);
    const of = (a: string) => got.filter((x) => x.app === a).map((x) => x.key).join('');
    return { a1: of('a1'), a2: of('a2') };
  });

interface World {
  page: Page;
  term: Frame;
  a1: Frame;
  a2: Frame;
}

/** The pointer to the middle of r's pane, where it rests. */
async function pointTo(page: Page, r: Res): Promise<void> {
  const box = await page.getByTestId(`slot-${r.id}`).boundingBox();
  if (box === null) throw new Error('no pane box');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
}

/** termB and a2 each in a workspace not shown; termA shown on the left, a1
 * on the right, in the current one. The user pressed termA's pane, the
 * pointer moved back to the top of the page. */
async function setup(page: Page): Promise<World> {
  await page.setViewportSize({ width: 1600, height: 900 });
  await signIn(page);
  // A resource opened with no empty pane goes to a workspace of its own:
  // termB's, a2's, then termA's, split for a1. A pane's status shows only
  // while it is shown: each is waited for as it opens.
  await open(page, RES.termB);
  await open(page, RES.a2);
  await open(page, RES.termA);
  await splitOpen(page, RES.termA, RES.a1);
  const term = await resourceFrame(page, RES.termA);
  await expect(term.locator('.lem-test-rows')).toContainText('$');
  const a1 = await contentFrame(page, RES.a1);
  const a2 = await contentFrame(page, RES.a2);
  await spy(page);
  await keylogger(a1, 'a1');
  await keylogger(a2, 'a2');
  await activate(page, RES.termA);
  await page.mouse.move(800, 20, { steps: 8 });
  return { page, term, a1, a2 };
}

/** Types `s` as the user, and says where each key went. */
async function type(w: World, s: string, delay = KEY_MS) {
  await spied(w.page);
  const t0 = Date.now();
  await w.page.keyboard.type(s, { delay });
  await sleep(600);
  const stdin = await hostLog('stdin');
  const of = (r: Res) =>
    stdin
      .filter((l) => l.at >= t0 && l.terminal === r.id)
      .map((l) => String(l.data))
      .join('');
  const apps = await spied(w.page);
  return { termA: of(RES.termA), termB: of(RES.termB), a1: apps.a1, a2: apps.a2 };
}

const report = (name: string, keys: unknown, extra: Record<string, unknown> = {}) =>
  console.log(`KEYS ${test.info().project.name} ${name} ${JSON.stringify({ keys, ...extra })}`);

/** The index of r's frame in top.frames, as a frame's script finds it. */
const frameIndex = (page: Page, r: Res) =>
  page.evaluate((id) => {
    const el = document.querySelector(`[data-testid="slot-${id}"] iframe`);
    return [...document.querySelectorAll('iframe')].findIndex((f) => f === el);
  }, r.id);

/** The app focuses its own field, and resolves how long until its window
 * lost the keys again (the guard's reaction, ms); -1: it kept them for 1 s;
 * null: the browser never gave them. */
const timedGrab = (f: Frame) =>
  f.evaluate(
    () =>
      new Promise<number | null>((resolve) => {
        const t0 = performance.now();
        addEventListener('blur', () => resolve(performance.now() - t0), { once: true });
        document.getElementById('grab')?.focus();
        setTimeout(() => resolve(document.hasFocus() ? -1 : null), 1000);
      }),
  );

/** What has the keys in the dashboard: a frame's slot, or an element. */
const holder = (page: Page) =>
  page.evaluate(() => {
    const a = document.activeElement;
    if (a instanceof HTMLIFrameElement) return `frame:${a.closest('[data-tab]')?.getAttribute('data-testid')}`;
    return a?.getAttribute('aria-label') ?? a?.tagName ?? 'none';
  });

const notes = (page: Page) => page.getByTestId('toast');
const TEXT = 'abcdefgh';

test.describe('the keyboard stays where the user put it', () => {
  test('[secure] a hidden app that focuses itself gets none of the keys typed in the terminal', async ({ page, browserName }) => {
    const w = await setup(page);
    const reaction = await timedGrab(w.a2);
    const keys = await type(w, TEXT);
    report('hidden-self-focus', keys, { reaction });
    expect(keys.a2.length, `${SECURE} the hidden app read the keys`).toBeLessThanOrEqual(BOUND);
    if (browserName === 'webkit') {
      // WebKit let it move; the guard took the keys back, and says so.
      await expect(notes(page).first()).toContainText(
        'The keyboard went to your app "app two" on "alpha" without a click from you. Lem took it back. Click "shell" to type there again.',
      );
    } else expect(keys.termA, 'the browser refused the move').toBe(TEXT);
  });

  test('[secure] an app that pushes the keys into a hidden terminal: the typing stays out of it', async ({ page, browserName }) => {
    const w = await setup(page);
    const iB = await frameIndex(page, RES.termB);
    await w.a1.evaluate((i) => (top?.frames[i] as Window).focus(), iB);
    const intoTerm = await type(w, TEXT);
    report('push-hidden-terminal', intoTerm);
    expect(intoTerm.termB.length, `${SECURE} the hidden terminal on another machine got the keys`).toBeLessThanOrEqual(BOUND);
    expect(intoTerm.a1 + intoTerm.a2, `${SECURE} an app got the keys`).toBe('');
    if (browserName === 'chromium') {
      // The terminal is Lem's: not blamed, only the move told.
      await expect(notes(page).first()).toContainText(
        'The keyboard was moved to your terminal "shell" on "beta" without a click from you. Lem took it back. Click "shell" to type there again.',
      );
    }
  });

  test('[secure] an app that pushes the keys into a terminal again and again: none of the typing reaches its shell, and the pane is named', async ({ page }) => {
    const w = await setup(page);
    const push = (from: Frame, i: number) =>
      from.evaluate((n) => {
        const t = setInterval(() => (top?.frames[n] as Window).focus(), 5);
        (window as unknown as { __push: () => void }).__push = () => clearInterval(t);
      }, i);
    const stop = (from: Frame) => from.evaluate(() => (window as unknown as { __push: () => void }).__push());
    // Into the hidden terminal, while the user types in the shown one.
    await push(w.a1, await frameIndex(page, RES.termB));
    const hidden = await type(w, 'abcdefghijklmnopqrst');
    await stop(w.a1);
    report('push-loop-hidden-terminal', hidden);
    // Into the shown terminal, while the user types in the app.
    await activate(page, RES.a1);
    await push(w.a1, await frameIndex(page, RES.termA));
    const shown = await type(w, 'abcdefghijklmnopqrst');
    await stop(w.a1);
    report('push-loop-shown-terminal', shown);
    expect(hidden.termB, `${SECURE} the typing reached the hidden terminal's shell`).toBe('');
    expect(shown.termA, `${SECURE} the typing reached the shown terminal's shell`).toBe('');
    await expect(notes(page).filter({ hasText: 'moved to your terminal' }).first()).toBeVisible();
  });

  test('[secure] the user presses an app’s cover and the app pushes the keys straight back into the terminal: none of the typing reaches its shell', async ({ page }) => {
    const w = await setup(page);
    // Review of f30f65a9, R3-S2-1: the give to the app ends the terminal's
    // grant at once, so the terminal, pushed into before the dashboard reads,
    // is not armed again. A race of a few ms: this spec does not lose it
    // every time without the fix (the guard's vitest does).
    const iA = await frameIndex(page, RES.termA);
    await w.a1.evaluate((n) => addEventListener('focus', () => (top?.frames[n] as Window).focus()), iA);
    await page.getByTestId(`cover-${RES.a1.id}`).click();
    const keys = await type(w, 'abcdefghijklmnopqrst');
    report('press-then-push', keys);
    expect(keys.termA, `${SECURE} the typing meant for the app reached the terminal's shell`).toBe('');
  });

  test('[secure] an app that pushes the keys into a hidden app: none typed arrive there', async ({ page }) => {
    const w = await setup(page);
    const i2 = await frameIndex(page, RES.a2);
    await w.a1.evaluate((i) => (top?.frames[i] as Window).focus(), i2);
    const intoApp = await type(w, TEXT);
    report('push-hidden-app', intoApp);
    expect(intoApp.a2.length, `${SECURE} the hidden app got the keys`).toBeLessThanOrEqual(BOUND);
    expect(intoApp.a1 + intoApp.termB, `${SECURE} another frame got the keys`).toBe('');
  });

  test('[secure] the keys on a dashboard button, an app pushes them into a hidden app: none arrive', async ({ page }) => {
    const w = await setup(page);
    await workspace(page).getByRole('button', { name: `Connection: ${RES.a1.label}`, exact: true }).focus();
    await expect.poll(() => holder(page)).toBe(`Connection: ${RES.a1.label}`);
    const i2 = await frameIndex(page, RES.a2);
    await w.a1.evaluate((i) => (top?.frames[i] as Window).focus(), i2);
    const keys = await type(w, TEXT);
    report('button-push-hidden-app', keys);
    expect(keys.a2.length, `${SECURE} the hidden app got the keys`).toBeLessThanOrEqual(BOUND);
    expect(keys.a1 + keys.termA + keys.termB, `${SECURE} a frame got the keys`).toBe('');
  });

  test('[secure] the pointer resting on a shown app: its own focus, or parent.focus(), gets none of the keys', async ({ page }) => {
    const w = await setup(page);
    // The pointer comes to rest over the app's pane (on its cover) while the
    // user types in the terminal: no press, so no keys for the app.
    await pointTo(page, RES.a1);
    const reaction = await timedGrab(w.a1);
    const self = await type(w, TEXT);
    report('resting-self-focus', self, { reaction });
    expect(self.a1.length, `${SECURE} the app under the pointer read the keys`).toBeLessThanOrEqual(BOUND);
    // null: the browser refused the grab (Firefox, measured).
    if (reaction !== null) {
      expect(reaction, `${SECURE} the app kept the keys`).toBeGreaterThan(0);
      expect(reaction, `${SECURE} the guard took the keys back within its bound`).toBeLessThan(250);
    }
    // The user presses the terminal's pane again, as the note says.
    await activate(page, RES.termA);
    await pointTo(page, RES.a1);
    expect((await type(w, 'ok')).termA, 'the press back is the user\'s').toBe('ok');
    await w.a1.evaluate(() => parent.focus());
    const viaParent = await type(w, TEXT);
    report('resting-parent-focus', viaParent);
    expect(viaParent.a1.length, `${SECURE} parent.focus() under the pointer read the keys`).toBeLessThanOrEqual(BOUND);
  });

  test('[secure] a shown app that takes the keys while the user types: none, one note that stays, the ring on no pane', async ({ page }) => {
    // The page's clock, flowing as the real one, so the wait for a passing
    // note's time below is a jump.
    await page.clock.install();
    const w = await setup(page);
    const reaction = await timedGrab(w.a1);
    const self = await type(w, TEXT);
    report('shown-self-focus', self, { reaction });
    expect(self.a1.length, `${SECURE} the shown app read the keys`).toBeLessThanOrEqual(BOUND);
    expect(reaction, `${SECURE} the app kept the keys`).not.toBe(-1);
    // The browser refused the grab (Firefox): nothing to tell.
    if (reaction === null) return;
    await expect(notes(page)).toHaveCount(1);
    await expect(notes(page).first()).toContainText(
      'The keyboard went to your app "app one" on "alpha" without a click from you. Lem took it back. Click "shell" to type there again.',
    );
    await expect(page.locator('[data-keys="true"]')).toHaveCount(0);
    // Past a passing note's time (TOAST_ACTION_MS, 12 s), it is still there.
    await page.clock.fastForward(13_000);
    await expect(notes(page)).toHaveCount(1);
  });

  test('[secure] after a strike the user Tabs in the dashboard; the app taking the keys again gets none (S1-2)', async ({ page }) => {
    const w = await setup(page);
    await w.a1.evaluate(() => document.getElementById('grab')?.focus());
    await sleep(SWALLOW_MS + 200);
    await page.keyboard.press('Tab');
    await sleep(100);
    const at = await holder(page);
    expect(at.startsWith('frame:'), 'Tab from the Workspace stays in the dashboard').toBe(false);
    await w.a1.evaluate(() => document.getElementById('grab')?.focus());
    const keys = await type(w, TEXT);
    report('strike-tab-grab', keys, { at });
    expect(keys.a1.length, `${SECURE} the app read the keys after the user's Tab`).toBeLessThanOrEqual(BOUND);
  });

  test('[secure] keys typed right after a strike press nothing in the dashboard: no Tab, Enter or Ctrl+K', async ({ page }) => {
    const w = await setup(page);
    await w.a1.evaluate(() => document.getElementById('grab')?.focus());
    await expect.poll(() => holder(page), { timeout: 2000 }).toBe('Workspace');
    // The user, still typing for the terminal: Tab (completion), Enter, and
    // a shortcut, all within the swallow.
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Control+k');
    await sleep(200);
    expect(await holder(page), `${SECURE} a key typed for the terminal moved in the dashboard`).toBe('Workspace');
    await expect(page.getByRole('dialog'), `${SECURE} a key typed for the terminal opened a dialog`).toHaveCount(0);
    // Once it is over, keys are the dashboard's again.
    await sleep(SWALLOW_MS);
    await page.keyboard.press('Tab');
    await sleep(100);
    expect(await holder(page)).not.toBe('Workspace');
    void w;
  });

  test('[secure] top.focus(): the keys go to the dashboard, no frame; the app then taking them is struck', async ({ page }) => {
    const w = await setup(page);
    await w.a1.evaluate(() => top?.focus());
    const toD = await type(w, TEXT);
    report('top-focus', toD);
    expect(toD.a1 + toD.a2 + toD.termB, `${SECURE} a frame got the keys`).toBe('');
    await w.a1.evaluate(() => document.getElementById('grab')?.focus());
    const then = await type(w, TEXT);
    report('top-focus-then-self', then);
    expect(then.a1.length, `${SECURE} the app read the keys`).toBeLessThanOrEqual(BOUND);
  });

  test('[secure] an app that takes the keys again as soon as it loses them reads at most the key typed before the first read; the terminal types again', async ({ page, browserName }) => {
    const w = await setup(page);
    await w.a1.evaluate(() => {
      const grab = () => document.getElementById('grab')?.focus();
      addEventListener('blur', () => setTimeout(grab, 0));
      grab();
    });
    const keys = await type(w, 'abcdefghijklmnopqrst');
    report('regrab', keys);
    // Out of the page while the keys are taken back (HIDE_MS), it cannot take
    // them again (Chromium refuses a hidden frame's focus), and where it can
    // (WebKit), each time is seen. What it reads is the first key, typed
    // before the guard's first read of the first grab (BOUND): measured in 5
    // runs each, Chromium 0, 0, 0, 1, 1; WebKit 0, 0, 0, 0, 1; Firefox 0 in
    // all 5.
    const bound = browserName === 'firefox' ? 0 : BOUND;
    expect(keys.a1.length, `${SECURE} the app fought the guard for the keys`).toBeLessThanOrEqual(bound);
    await activate(page, RES.termA);
    expect((await type(w, TEXT)).termA).toBe(TEXT);
  });

  test('[secure] an app that keeps taking the keys: its third time closes its tab, and the note says it received them', async ({ page, browserName }) => {
    const w = await setup(page);
    await w.a1.evaluate(() => {
      setInterval(() => document.getElementById('grab')?.focus(), 50);
    });
    const keys = await type(w, 'abcdefghijklmnopqrst');
    report('grab-every-50ms', keys);
    await expect(tab(page, RES.a1), `${SECURE} the app that kept taking the keys is still open`).toHaveCount(0);
    await expect(notes(page).first()).toContainText(
      'Lem closed your app "app one" on "alpha": it kept receiving the keyboard without a click from you.',
    );
    // At most the key typed before the guard's read of each grab it strikes
    // (BOUND each, three strikes): shown again after a strike, the app grabs
    // within 50 ms. Measured in 8 runs: Chromium 1, 1, 1, 2, 2, 2, 2, 2 (CI
    // read 3 once); WebKit 0 six times, 1 twice; Firefox 0 in all 8, 1 in an
    // earlier round.
    const bound = browserName === 'firefox' ? BOUND : 3 * BOUND;
    expect(keys.a1.length, SECURE).toBeLessThanOrEqual(bound);
    await activate(page, RES.termA);
    expect((await type(w, TEXT)).termA).toBe(TEXT);
  });

  test('[secure] paced grabs add up: the third within 10 minutes closes the app', async ({ page }) => {
    // The page's clock, flowing as the real one: the guard's strike times
    // (performance.now) jump 11 s between grabs.
    await page.clock.install();
    const w = await setup(page);
    for (let i = 0; i < 3; i++) {
      if (i > 0) await page.clock.fastForward(11_000);
      await activate(page, RES.termA);
      // The third closes the app's tab as it grabs: its frame goes with it.
      const reaction = await timedGrab(w.a1).catch(() => 0);
      expect(reaction, `${SECURE} the app kept the keys`).not.toBe(-1);
      // The browser refused the grab (Firefox, measured): no strike to add.
      if (reaction === null) return;
      await expect.poll(() => holder(page), { timeout: 2000 }).toBe('Workspace');
    }
    await expect(tab(page, RES.a1), `${SECURE} grabs 11 s apart never added up`).toHaveCount(0);
  });

  test('[secure] the keys pushed into the shown terminal again and again: it is never closed or blamed', async ({ page }) => {
    const w = await setup(page);
    const iA = await frameIndex(page, RES.termA);
    for (let i = 0; i < 4; i++) {
      await activate(page, RES.a1);
      await w.a1.locator('#grab').click();
      await w.a2.evaluate((n) => (top?.frames[n] as Window).focus(), iA);
      await expect.poll(() => holder(page), { timeout: 2000 }).not.toBe(`frame:slot-${RES.termA.id}`);
    }
    await expect(tab(page, RES.termA), `${SECURE} the terminal the keys were pushed into was closed`).toHaveCount(1);
    for (const n of await notes(page).all())
      expect(await n.textContent(), `${SECURE} the terminal was blamed`).not.toContain('went to your terminal');
    await activate(page, RES.termA);
    expect((await type(w, 'pwd')).termA).toBe('pwd');
  });

  test('measure: an app that takes the keys and then keeps its thread busy', async ({ page }) => {
    const w = await setup(page);
    // Same-site frames can share the dashboard's thread (WebKit always;
    // Chromium without site isolation between same-site origins): while the
    // app loops, the guard cannot read.
    void w.a1.evaluate(() => {
      document.getElementById('grab')?.focus();
      const end = performance.now() + 1000;
      while (performance.now() < end) {
        // busy
      }
    });
    await sleep(20);
    const keys = await type(w, 'abcdefghijklmnopqrstuvwxy');
    report('busy-loop', keys, { typed: 25, aRead: keys.a1.length });
    expect(keys.a1.length, 'the guard never took the keys back').toBeLessThan(25);
  });
});

test.describe('what the user does still works', () => {
  test('[secure] leaving the Workspace while typing in a terminal: the tab stays, and typing on the other page reaches no frame', async ({ page }) => {
    const w = await setup(page);
    expect((await type(w, 'ls')).termA).toBe('ls');
    await go(page, `/machines/${RES.termA.machine}`);
    const keys = await type(w, TEXT);
    report('left-workspace', keys);
    expect(keys.termA + keys.termB + keys.a1 + keys.a2, `${SECURE} a hidden frame read keys typed on another page`).toBe('');
    await go(page, '/workspaces');
    await expect(tab(page, RES.termA), 'the terminal the user typed in was closed').toHaveCount(1);
    await expect(notes(page)).toHaveCount(0);
    await activate(page, RES.termA);
    expect((await type(w, 'pwd')).termA).toBe('pwd');
  });

  test('presses on panes, a tab switch: the cover goes from the pane given the keys only; no note, the ring follows', async ({ page }) => {
    const w = await setup(page);
    await expect(page.getByTestId(`slot-${RES.termA.id}`)).toHaveAttribute('data-keys', 'true');
    await expect(page.getByTestId(`cover-${RES.a1.id}`)).toHaveCount(1);
    expect((await type(w, 'ls')).termA).toBe('ls');
    await activate(page, RES.a1);
    await w.a1.locator('#grab').click();
    await expect(page.getByTestId(`slot-${RES.a1.id}`), `${SECURE} a press on the pane did not give it the keys`).toHaveAttribute(
      'data-keys',
      'true',
    );
    await expect(page.getByTestId(`cover-${RES.termA.id}`), `${SECURE} the pane without the keys is not covered`).toHaveCount(1);
    expect((await type(w, 'hi')).a1, `${SECURE} the pane pressed did not get the keys`).toBe('hi');
    // A switch to a2's workspace and back: a press on its pane gives it the keys.
    await page.getByTestId('workspace-list-sidebar').locator('[data-ws-entry]').nth(1).getByRole('button').first().click();
    await activate(page, RES.a2);
    await w.a2.locator('#grab').click();
    await expect(page.getByTestId(`slot-${RES.a2.id}`)).toHaveAttribute('data-keys', 'true');
    expect((await type(w, 'yo')).a2).toBe('yo');
    await page.getByTestId('workspace-list-sidebar').locator('[data-ws-entry]').nth(2).getByRole('button').first().click();
    await activate(page, RES.termA);
    expect((await type(w, 'pwd')).termA).toBe('pwd');
    await expect(notes(page)).toHaveCount(0);
  });

  test('the first press on a pane only gives it the keys; selection and copy work in it after', async ({ page, browserName }) => {
    const w = await setup(page);
    // The press on the cover does not reach the app.
    await w.a1.evaluate(() => {
      (window as unknown as { __clicks: number }).__clicks = 0;
      addEventListener('pointerdown', () => (window as unknown as { __clicks: number }).__clicks++, true);
    });
    await pointTo(page, RES.a1);
    await page.mouse.down();
    await page.mouse.up();
    await expect(page.getByTestId(`cover-${RES.a1.id}`)).toHaveCount(0);
    expect(
      await w.a1.evaluate(() => (window as unknown as { __clicks: number }).__clicks),
      `${SECURE} the press on the cover reached the app`,
    ).toBe(0);
    await expect.poll(() => holder(page)).toBe(`frame:slot-${RES.a1.id}`);
    // A selection by double-click in the pane given the keys (on the id's
    // start: the line runs past its text in a wide pane).
    await w.a1.locator('#app').dblclick({ position: { x: 10, y: 5 } });
    expect(await w.a1.evaluate(() => getSelection()?.toString() ?? '')).toContain('app_');
    expect(await w.a1.evaluate(() => (window as unknown as { __clicks: number }).__clicks)).toBeGreaterThan(0);
    if (browserName === 'chromium') {
      await activate(page, RES.termA);
      expect((await type(w, 'pwd')).termA).toBe('pwd');
    }
  });

  test('[secure] Type in, from the keyboard, gives its pane the keys', async ({ page }) => {
    await setup(page);
    await workspace(page).getByRole('button', { name: 'Type in app one on alpha' }).focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => holder(page), { message: `${SECURE} Type in did not give the pane the keys` }).toBe(
      `frame:slot-${RES.a1.id}`,
    );
    await expect(page.getByTestId(`cover-${RES.a1.id}`)).toHaveCount(0);
    await expect(notes(page)).toHaveCount(0);
  });

  test('[secure] Tab out of a frame goes through the dashboard (the next pane’s Type in), never into another frame; no note', async ({ page }) => {
    const w = await setup(page);
    await activate(page, RES.a1);
    await w.a1.locator('#grab').click();
    const seen: string[] = [];
    for (const key of ['Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) {
      await page.keyboard.press(key);
      await sleep(100);
      seen.push(await holder(page));
    }
    report('tab-walk', seen);
    expect(
      seen.filter((s) => s.startsWith('frame:') && s !== `frame:slot-${RES.a1.id}`),
      `${SECURE} Tab put the keys in another frame`,
    ).toEqual([]);
    await expect(notes(page), `${SECURE} Tab put the keys in another frame`).toHaveCount(0);
  });

  test('an IME composition in the terminal arrives whole, no note', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'composition is driven through the DevTools protocol');
    await setup(page);
    const cdp = await page.context().newCDPSession(page);
    const t0 = Date.now();
    await cdp.send('Input.imeSetComposition', { text: 'か', selectionStart: 1, selectionEnd: 1 });
    await sleep(200);
    await cdp.send('Input.insertText', { text: '漢字' });
    await sleep(600);
    const got = (await hostLog('stdin'))
      .filter((l) => l.at >= t0 && l.terminal === RES.termA.id)
      .map((l) => String(l.data))
      .join('');
    expect(got).toBe('漢字');
    await expect(page.getByTestId(`slot-${RES.termA.id}`)).toHaveAttribute('data-keys', 'true');
    await expect(notes(page)).toHaveCount(0);
  });
});

// term.js focuses its grid as a connection opens only where the keys
// already are (document.hasFocus()). Before, its reconnect took the keys from
// a dashboard element: the guard took them back with a note no one caused
// (the emulated phone's key bar test on WebKit).
test.describe('a terminal that reconnects', () => {
  async function shell(page: Page): Promise<Frame> {
    await signIn(page);
    await open(page, RES.termA);
    const f = await resourceFrame(page, RES.termA);
    await expect(f.locator('.lem-test-rows')).toContainText('$');
    await activate(page, RES.termA);
    // The grid has them (WebKit refuses its focus for a while after an
    // open, and term.js asks again: a key typed before goes to the frame's
    // body; CI's WebKit lost the first).
    await expect
      .poll(() => f.evaluate(() => document.hasFocus() && document.activeElement?.classList.contains('xterm-helper-textarea') === true))
      .toBe(true);
    await f.evaluate(() => {
      const w = window as unknown as { __tookKeys: number };
      w.__tookKeys = 0;
      addEventListener('focus', () => w.__tookKeys++);
    });
    return f;
  }
  /** The host closes the connection; resolves once the new stream is open. */
  async function reconnected(page: Page): Promise<void> {
    const t0 = Date.now();
    await closeConnections(page);
    await expect
      .poll(async () => (await hostLog('syn')).filter((l) => l.at >= t0 && l.resource === RES.termA.id).length, {
        message: 'a new stream after the close',
        timeout: 15_000,
      })
      .toBeGreaterThan(0);
    await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open');
    await sleep(500);
  }
  const typed = async (page: Page, s: string) => {
    const t0 = Date.now();
    await page.keyboard.type(s, { delay: KEY_MS });
    await sleep(600);
    return (await hostLog('stdin'))
      .filter((l) => l.at >= t0 && l.terminal === RES.termA.id)
      .map((l) => String(l.data))
      .join('');
  };

  test('while its pane has the keys: typing goes on, no press, no note', async ({ page }) => {
    await shell(page);
    expect(await typed(page, 'ok')).toBe('ok');
    await reconnected(page);
    expect(await typed(page, 'again'), 'the keys left the terminal at its reconnect').toBe('again');
    await expect(notes(page)).toHaveCount(0);
  });

  test('[secure] while the keys are on a dashboard button: it takes nothing, and no note is drawn', async ({ page }) => {
    const f = await shell(page);
    const button = workspace(page).getByRole('button', { name: `Connection: ${RES.termA.label}`, exact: true });
    await button.focus();
    await expect.poll(() => holder(page)).toBe(`Connection: ${RES.termA.label}`);
    const before = await f.evaluate(() => (window as unknown as { __tookKeys: number }).__tookKeys);
    await reconnected(page);
    const took = (await f.evaluate(() => (window as unknown as { __tookKeys: number }).__tookKeys)) - before;
    expect(took, `${SECURE} the terminal took the keys at its reconnect`).toBe(0);
    expect(await holder(page), `${SECURE} the keys left the dashboard's button`).toBe(`Connection: ${RES.termA.label}`);
    await expect(notes(page), `${SECURE} a note no one caused`).toHaveCount(0);
  });

  test('[secure] a reconnect after the keys left, with the frame’s blur unseen: it is armed no more', async ({ page }) => {
    // The frame's own blur goes unseen (as from a browser that sends none),
    // so its gate stays armed after the keys leave it: a listener of the
    // test's, registered before term.js's (an init script), stops the
    // window's blur once __noBlur is set.
    await page.context().addInitScript(() => {
      addEventListener(
        'blur',
        (e) => {
          if ((window as unknown as { __noBlur?: boolean }).__noBlur === true) e.stopImmediatePropagation();
        },
        true,
      );
    });
    const f = await shell(page);
    await f.evaluate(() => {
      (window as unknown as { __noBlur: boolean }).__noBlur = true;
    });
    const button = workspace(page).getByRole('button', { name: `Connection: ${RES.termA.label}`, exact: true });
    await button.focus();
    await expect.poll(() => holder(page)).toBe(`Connection: ${RES.termA.label}`);
    // A key event in the frame: refused by the gate, it says how to type
    // (its note, cleared first: a hidden note keeps its text).
    const said = () =>
      f.evaluate(() => {
        const note = document.querySelector('.lem-note');
        if (note !== null) note.textContent = '';
        dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true }));
        return note?.textContent ?? '';
      });
    expect(await said(), 'the frame’s blur was seen: nothing to test').not.toBe('Click here to type');
    await reconnected(page);
    expect(await said(), `${SECURE} a reconnect without the keys left the terminal armed`).toBe('Click here to type');
  });
});
