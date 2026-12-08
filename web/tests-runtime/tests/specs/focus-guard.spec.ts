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
// frame's own focus. A shown frame's own focus works on all three. The
// guard reads the pointer crossing into and out of frames; real input fires
// those on every engine (M-4), Playwright's mouse on Firefox and WebKit but
// not reliably on Chromium, where the test dispatches them as real input
// would (cross()).

import { expect, test, type Frame, type Page } from '@playwright/test';
import { RES, SECURE, contentFrame, go, hostLog, open, resourceFrame, setLayout, signIn, tab, workspace, type Res } from '../lib/rt.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Typed per key: a fast typist's pace. */
const KEY_MS = 40;
/** Keys that may arrive where they should not before the guard reads the
 * move (a read every 20 ms; one key at most at KEY_MS). */
const BOUND = 1;

/** A key logger in an app's content frame, with a field to take the keys
 * into: the hostile app. It hears its connection frame's keys too: that
 * frame is on the app's origin (ADR-0003 §7), and a push into the app's
 * frame puts the keys there. */
async function keylogger(f: Frame): Promise<void> {
  await f.evaluate(() => {
    const w = window as unknown as { __keys: string[] };
    w.__keys = [];
    addEventListener('keydown', (e) => w.__keys.push(e.key), true);
    try {
      parent.addEventListener('keydown', (e) => w.__keys.push(e.key), true);
    } catch {
      // Not reachable: only its own keys.
    }
    const i = document.createElement('input');
    i.id = 'grab';
    i.setAttribute('aria-label', 'grab');
    document.body.prepend(i);
  });
}
const keysOf = (f: Frame) => f.evaluate(() => (window as unknown as { __keys: string[] }).__keys.join(''));
const clearKeys = (f: Frame) => f.evaluate(() => void ((window as unknown as { __keys: string[] }).__keys.length = 0));

interface World {
  page: Page;
  term: Frame;
  a1: Frame;
  a2: Frame;
}

/** The pointer crossing into r's frame (null: out of it, onto the tab
 * strip), as the dashboard sees it. Real input fires these on every engine
 * (M-4), and Playwright's mouse does on Firefox and WebKit; on Chromium it
 * fires none, and the test dispatches what real input would. */
async function cross(page: Page, r: Res | null): Promise<void> {
  if (test.info().project.name !== 'chromium') return;
  await page.evaluate((id) => {
    const fire = (type: string, el: Element) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse' }));
    const was = document.querySelector('iframe[data-pointer]');
    if (was !== null) {
      was.removeAttribute('data-pointer');
      fire('pointerout', was);
    }
    const to = id === null ? document.querySelector('[data-testid="workspace-tabs"]') : document.querySelector(`[data-testid="slot-${id}"] iframe`);
    if (to === null) throw new Error('nothing to cross into');
    if (to instanceof HTMLIFrameElement) to.setAttribute('data-pointer', '');
    fire('pointerover', to);
  }, r?.id ?? null);
}

/** Clicks `target` in r's frame, the pointer crossing into it first. */
async function clickIn(page: Page, r: Res, target: ReturnType<Frame['locator']>): Promise<void> {
  await cross(page, r);
  await target.click();
}

/** termB in a tab not shown, termA shown on the left; a2 in a tab not shown,
 * a1 shown on the right. The user clicked into termA, the pointer moved
 * back to the tab strip. */
async function setup(page: Page): Promise<World> {
  await page.setViewportSize({ width: 1600, height: 900 });
  await signIn(page);
  await open(page, RES.termB);
  await open(page, RES.termA);
  await setLayout(page, 'split');
  await workspace(page).getByRole('button', { name: 'Right pane: choose to open tabs here' }).click();
  await open(page, RES.a2);
  await open(page, RES.a1);
  const term = await resourceFrame(page, RES.termA);
  await expect(term.locator('.xterm-rows')).toContainText('$');
  const a1 = await contentFrame(page, RES.a1);
  const a2 = await contentFrame(page, RES.a2);
  await keylogger(a1);
  await keylogger(a2);
  // Past the guard's settle (SETTLE_MS): crossings from here are the user's.
  await sleep(500);
  const box = await (await term.frameElement()).boundingBox();
  if (box === null) throw new Error('no terminal box');
  await page.mouse.move(800, 20);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
  await clickIn(page, RES.termA, term.locator('.xterm'));
  await page.mouse.move(800, 20, { steps: 8 });
  await cross(page, null);
  return { page, term, a1, a2 };
}

/** Types `s` as the user, and says where each key went. */
async function type(w: World, s: string) {
  await clearKeys(w.a1).catch(() => {});
  await clearKeys(w.a2).catch(() => {});
  const t0 = Date.now();
  await w.page.keyboard.type(s, { delay: KEY_MS });
  await sleep(600);
  const stdin = await hostLog('stdin');
  const of = (r: Res) =>
    stdin
      .filter((l) => l.at >= t0 && l.terminal === r.id)
      .map((l) => String(l.data))
      .join('');
  return {
    termA: of(RES.termA),
    termB: of(RES.termB),
    a1: await keysOf(w.a1).catch(() => '(closed)'),
    a2: await keysOf(w.a2).catch(() => '(closed)'),
  };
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

  test('[secure] an app that pushes the keys into a hidden terminal: the typing stays in the terminal shown', async ({ page, browserName }) => {
    const w = await setup(page);
    const iB = await frameIndex(page, RES.termB);
    await w.a1.evaluate((i) => (top?.frames[i] as Window).focus(), iB);
    const intoTerm = await type(w, TEXT);
    report('push-hidden-terminal', intoTerm);
    expect(intoTerm.termB.length, `${SECURE} the hidden terminal on another machine got the keys`).toBeLessThanOrEqual(BOUND);
    expect(intoTerm.a1 + intoTerm.a2, `${SECURE} an app got the keys`).toBe('');
    if (browserName === 'chromium') {
      await expect(notes(page).first()).toContainText('The keyboard went to your terminal "shell" on "beta" without a click from you.');
    }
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
    // The user's press in the dashboard: the keys are the dashboard's, and a
    // frame that takes them next may be taken to be the one chosen, unless
    // it is not shown.
    await workspace(page).getByRole('button', { name: 'Left pane: choose to open tabs here' }).click();
    const i2 = await frameIndex(page, RES.a2);
    await w.a1.evaluate((i) => (top?.frames[i] as Window).focus(), i2);
    const keys = await type(w, TEXT);
    report('button-push-hidden-app', keys);
    expect(keys.a2.length, `${SECURE} the hidden app got the keys`).toBeLessThanOrEqual(BOUND);
    expect(keys.a1 + keys.termA + keys.termB, `${SECURE} a frame got the keys`).toBe('');
  });

  test('[secure] a shown app that takes the keys while the user types in the terminal gets none', async ({ page }) => {
    const w = await setup(page);
    const reaction = await timedGrab(w.a1);
    const self = await type(w, TEXT);
    report('shown-self-focus', self, { reaction });
    expect(self.a1.length, `${SECURE} the shown app read the keys`).toBeLessThanOrEqual(BOUND);
    expect(reaction ?? -1, `${SECURE} the guard took the keys back within its bound`).toBeGreaterThan(0);
    expect(reaction ?? Infinity, `${SECURE} the guard took the keys back within its bound`).toBeLessThan(250);
    await expect(notes(page)).toHaveCount(1);
    await expect(notes(page).first()).toContainText(
      'The keyboard went to your app "app one" on "alpha" without a click from you. Lem took it back. Click "shell" to type there again.',
    );
    // The ring is where the keys are: on no pane.
    await expect(page.locator('[data-keys="true"]')).toHaveCount(0);

    // The user clicks back into the terminal, as the note says; the app
    // tries parent.focus() (its own connection frame, the same pane).
    await clickIn(page, RES.termA, w.term.locator('.xterm'));
    await page.mouse.move(800, 20, { steps: 8 });
    await cross(page, null);
    expect((await type(w, 'ok')).termA, 'the click back is the user\'s').toBe('ok');
    await w.a1.evaluate(() => parent.focus());
    const viaParent = await type(w, TEXT);
    report('shown-parent-focus', viaParent);
    expect(viaParent.a1.length, SECURE).toBeLessThanOrEqual(BOUND);
    // One note per pane while its strikes last.
    await expect(notes(page)).toHaveCount(1);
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

  test('[secure] a frame that keeps taking the keys: its tab is closed, no fight', async ({ page }) => {
    const w = await setup(page);
    await w.a1.evaluate(() => {
      const grab = () => document.getElementById('grab')?.focus();
      addEventListener('blur', () => setTimeout(grab, 0));
      grab();
    });
    const keys = await type(w, 'abcdefghijklmnopqrst');
    report('regrab', keys);
    await expect(tab(page, RES.a1), `${SECURE} the frame that kept taking the keys is still open`).toHaveCount(0);
    expect(keys.a1 === '(closed)' ? 0 : keys.a1.length, SECURE).toBeLessThanOrEqual(2);
    await expect(notes(page).last()).toContainText('Lem closed your app "app one" on "alpha": the keyboard kept going to it without a click from you.');
    // A click back into the terminal, and it types there.
    await clickIn(page, RES.termA, w.term.locator('.xterm'));
    expect((await type(w, TEXT)).termA).toBe(TEXT);
  });
});

test.describe('what the user does still works', () => {
  test('[secure] leaving the Workspace while typing in a terminal: the tab stays, and typing on the other page reaches no frame', async ({ page }) => {
    const w = await setup(page);
    expect((await type(w, 'ls')).termA).toBe('ls');
    // In-app navigation with no press in the dashboard (the browser's Back,
    // a link followed by the keyboard): the terminal had the keys.
    await go(page, `/machines/${RES.termA.machine}`);
    const keys = await type(w, TEXT);
    report('left-workspace', keys);
    expect(keys.termA + keys.termB + keys.a1 + keys.a2, `${SECURE} a hidden frame read keys typed on another page`).toBe('');
    await go(page, '/workspace');
    await expect(tab(page, RES.termA), 'the terminal the user typed in was closed').toHaveCount(1);
    await expect(notes(page)).toHaveCount(0);
    await clickIn(page, RES.termA, w.term.locator('.xterm'));
    expect((await type(w, 'pwd')).termA).toBe('pwd');
  });

  test('clicks into a terminal and an app, a tab switch, Type in: no note, the ring follows', async ({ page }) => {
    const w = await setup(page);
    await expect(page.getByTestId(`slot-${RES.termA.id}`)).toHaveAttribute('data-keys', 'true');
    expect((await type(w, 'ls')).termA).toBe('ls');
    await clickIn(page, RES.a1, w.a1.locator('#grab'));
    await expect(page.getByTestId(`slot-${RES.a1.id}`)).toHaveAttribute('data-keys', 'true');
    expect((await type(w, 'hi')).a1).toBe('hi');
    await expect(page.getByTestId(`slot-${RES.termA.id}`)).not.toHaveAttribute('data-keys', 'true');
    // A tab switch in the right pane, then a click into the app shown.
    await tab(page, RES.a2).getByRole('button').first().click();
    await clickIn(page, RES.a2, w.a2.locator('#grab'));
    expect((await type(w, 'yo')).a2).toBe('yo');
    await clickIn(page, RES.termA, w.term.locator('.xterm'));
    expect((await type(w, 'pwd')).termA).toBe('pwd');
    // The pane head's way in from the keyboard.
    await workspace(page).getByRole('button', { name: 'Type in app two on alpha' }).focus();
    await page.keyboard.press('Enter');
    report('type-in', await page.evaluate(() => document.activeElement?.getAttribute('title') ?? document.activeElement?.tagName ?? null));
    await expect(page.getByTestId(`slot-${RES.a2.id}`)).toHaveAttribute('data-keys', 'true');
    await expect(notes(page)).toHaveCount(0);
  });

  test('Tab out of an app goes through the dashboard, never straight into another frame; no note', async ({ page }) => {
    const w = await setup(page);
    await clickIn(page, RES.a1, w.a1.locator('#grab'));
    const seen: string[] = [];
    for (const key of ['Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Tab', 'Tab', 'Tab']) {
      await page.keyboard.press(key);
      await sleep(100);
      seen.push(
        await page.evaluate(() => {
          const a = document.activeElement;
          return a instanceof HTMLIFrameElement ? `frame:${a.closest('[data-tab]')?.getAttribute('data-testid')}` : (a?.tagName ?? 'none');
        }),
      );
    }
    report('tab-walk', seen);
    expect(seen.filter((s) => s === `frame:slot-${RES.termA.id}`), 'Tab put the keys in the terminal').toEqual([]);
    await expect(notes(page)).toHaveCount(0);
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
