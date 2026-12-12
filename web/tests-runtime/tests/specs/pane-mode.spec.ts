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

// Pane mode (ADR-0015 §6.4 as amended 2026-12-12, §6.7; step 5, LEM_PANES
// on): the panes from the keyboard.
//
//   - WB-04: the chord (Ctrl+Shift+Space) in a terminal enters limited pane
//     mode with that pane selected; nothing reaches the engine; Ctrl+Space
//     still sends NUL; a view-only guest's terminal enters it too.
//   - WB-05: in pane mode no key reaches any frame; an unbound key returns
//     the keys to the pane they came from; Enter gives them to the selected
//     pane; entered by a terminal, h then Enter selects nothing.
//   - Limited pane mode (a terminal can forge focus_out, review of #335
//     S2-1): x, a digit, %, Shift+arrows, z only leave; Up then an
//     immediate Enter moves no keys; the chord in the dashboard unlocks the
//     full set.
//   - The full set: split, zoom, close, move and workspaces.
//   - WB-11: a shared pane's status carries its whose mark.
//   - WB-02: an app frame's focus_out never enters pane mode, and what is
//     typed next reaches no terminal; a terminal not holding the keys cannot
//     enter it either.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import {
  D,
  RES,
  SECURE,
  activate,
  contentFrame,
  hostLog,
  open,
  resourceFrame,
  setGlobalHooks,
  signIn,
  workspace,
  type Res,
} from '../lib/rt.ts';
import { openAsViewer } from '../lib/viewer.ts';

test.afterEach(async () => {
  await setGlobalHooks([]);
});

const CHORD = 'Control+Shift+Space';
/** Through the layout's settle before a press (Tiling.tsx SETTLE_MS). */
const SETTLE_MS = 300;
/** Limited pane mode's Enter: a pane selected at least this long (runtime/pane-mode.ts ENTER_DWELL_MS). */
const DWELL_MS = 500;

/** r's pane header (by resource: both terminals are "shell"). */
const head = (page: Page, r: Res | 'empty') =>
  r === 'empty'
    ? workspace(page).locator('[data-testid="pane-head"][data-pane=""]')
    : workspace(page).getByTestId('pane-head').filter({ has: page.getByTestId(`tab-${r.id}`) });
const status = (page: Page) => workspace(page).getByTestId('pane-status');
const heads = (page: Page) => workspace(page).getByTestId('pane-head');
const box = (page: Page) => workspace(page).getByTestId('panes');
const slot = (page: Page, r: Res) => page.getByTestId(`slot-${r.id}`);

async function inPaneMode(page: Page, selected: Res | 'empty', level: 'limited' | 'full' = 'limited') {
  await expect(head(page, selected).getByTestId('pane-status')).toHaveCount(1);
  await expect(status(page)).toHaveCount(1);
  await expect(status(page)).toHaveAttribute('data-level', level);
  // The keys are the dashboard's: no frame has them.
  expect(await page.evaluate(() => document.activeElement?.tagName), `${SECURE} a frame has the keys in pane mode`).not.toBe('IFRAME');
  // The ring follows the keys (§6.2): no pane has it in pane mode.
  await expect(workspace(page).locator('[data-tone="active"]')).toHaveCount(0);
}

async function outOfPaneMode(page: Page) {
  await expect(status(page)).toHaveCount(0);
  await expect(box(page)).not.toHaveAttribute('data-pane-mode', /.+/);
}

/** What reached r's shell since t0, as the fake host logged it. */
async function typed(r: Res, t0: number): Promise<string> {
  return (await hostLog('stdin'))
    .filter((l) => l.at >= t0 && l.terminal === r.id)
    .map((l) => String(l.data))
    .join('');
}

/** The frame has the keys (its document is focused). */
const hasKeys = (f: Frame) => expect.poll(() => f.evaluate(() => document.hasFocus()), { timeout: 5000 });
/** The terminal takes typing: its grid has the keys. */
const ready = (f: Frame) =>
  expect.poll(() => f.evaluate(() => document.hasFocus() && document.activeElement?.tagName === 'TEXTAREA'), { timeout: 5000 }).toBe(true);

/** A compromised terminal's script (an xterm bug): focus_out at a moment it picks. */
const forge = (f: Frame) => f.evaluate((d) => parent.postMessage({ v: 1, t: 'focus_out' }, d), D);

/** Records every key event the frame's window sees. */
async function logKeys(f: Frame): Promise<void> {
  await f.evaluate(() => {
    const w = window as unknown as { __keys: string[] };
    w.__keys = [];
    for (const t of ['keydown', 'keypress', 'keyup', 'beforeinput', 'input'])
      document.addEventListener(t, (e) => w.__keys.push(`${t}:${(e as KeyboardEvent).key ?? ''}`), true);
  });
}
const keysSeen = (f: Frame) => f.evaluate(() => (window as unknown as { __keys: string[] }).__keys.slice());

/** termA on the left, termB on the right, termA given the keys. */
async function twoTerminals(page: Page) {
  await setGlobalHooks(['panes']);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.termA);
  await head(page, RES.termA).getByRole('button', { name: 'Split right' }).click();
  await expect(workspace(page).getByTestId('empty-pane')).toBeVisible();
  await open(page, RES.termB);
  await expect(heads(page)).toHaveCount(2);
  const a = await resourceFrame(page, RES.termA);
  const b = await resourceFrame(page, RES.termB);
  await expect(a.locator('.lem-test-rows')).toContainText('$');
  await expect(b.locator('.lem-test-rows')).toContainText('$');
  await page.waitForTimeout(SETTLE_MS + 100);
  await activate(page, RES.termA);
  await ready(a);
  return { a, b };
}

const xOf = async (page: Page, r: Res) => {
  const b = await slot(page, r).boundingBox();
  if (b === null) throw new Error('not drawn');
  return b.x;
};

const currentWs = (page: Page) => page.locator('[data-ws-drop][data-current="true"]').first().getAttribute('data-ws-drop');

/** A second workspace, then back to the first, the keys in termA again. */
async function secondWorkspace(page: Page, a: Frame): Promise<{ first: string | null; second: string | null }> {
  const first = await currentWs(page);
  await page.getByRole('button', { name: 'New workspace' }).first().click();
  await expect.poll(() => currentWs(page)).not.toBe(first);
  const second = await currentWs(page);
  await page.locator(`[data-ws-drop="${first}"]`).first().click();
  await expect.poll(() => currentWs(page)).toBe(first);
  await page.waitForTimeout(SETTLE_MS + 100);
  await activate(page, RES.termA);
  await ready(a);
  return { first, second };
}

test(`${SECURE} WB-04: the chord in a terminal enters limited pane mode with that pane selected; it reaches no program; Ctrl+Space still sends NUL`, async ({ page }) => {
  const { a } = await twoTerminals(page);
  const t0 = Date.now() - 1000;
  await page.keyboard.type('ab');
  await page.keyboard.press('Control+Space');
  await expect.poll(() => typed(RES.termA, t0)).toBe('ab\u0000');
  const t1 = Date.now();
  await page.keyboard.press(CHORD);
  await inPaneMode(page, RES.termA);
  await expect(status(page)).toHaveText(/Enter to type here$/);
  await expect(box(page)).toHaveAttribute('data-pane-mode', 'frame');
  await hasKeys(a).toBe(false);
  await page.waitForTimeout(500);
  expect(await typed(RES.termA, t1), `${SECURE} the chord reached the shell`).toBe('');
  // Output of any bytes never enters pane mode: only a trusted key does.
  await page.keyboard.press('Escape');
  await outOfPaneMode(page);
  await hasKeys(a).toBe(true);
  await a.evaluate(() => {
    for (const type of ['keydown', 'keyup'])
      window.dispatchEvent(new KeyboardEvent(type, { key: ' ', code: 'Space', ctrlKey: true, shiftKey: true, bubbles: true }));
  });
  await page.waitForTimeout(300);
  await outOfPaneMode(page);
});

test(`${SECURE} WB-05: in pane mode no key reaches any frame; an unbound key returns the keys to the pane they came from, and is dropped`, async ({ page }) => {
  const { a, b } = await twoTerminals(page);
  await logKeys(a);
  await logKeys(b);
  const t0 = Date.now();
  await page.keyboard.press(CHORD);
  await inPaneMode(page, RES.termA);
  const before = [...(await keysSeen(a))];
  await page.keyboard.press('ArrowRight');
  await inPaneMode(page, RES.termB);
  await page.keyboard.press('ArrowLeft');
  await inPaneMode(page, RES.termA);
  await page.keyboard.press('ArrowRight');
  await inPaneMode(page, RES.termB);
  // No binding: the keys go back to termA, not to the selected termB, and
  // the key reaches no one.
  await page.keyboard.press('7');
  await outOfPaneMode(page);
  await ready(a);
  await hasKeys(b).toBe(false);
  expect(await keysSeen(b), `${SECURE} a key typed in pane mode reached termB's frame`).toEqual([]);
  expect((await keysSeen(a)).slice(before.length).filter((k) => !k.startsWith('keyup:')), `${SECURE} a key typed in pane mode reached termA's frame`).toEqual([]);
  await page.waitForTimeout(300);
  expect(await typed(RES.termA, t0), `${SECURE} a key typed in pane mode reached termA's shell`).toBe('');
  expect(await typed(RES.termB, t0), `${SECURE} a key typed in pane mode reached termB's shell`).toBe('');
  await page.keyboard.type('ok');
  await expect.poll(() => typed(RES.termA, t0)).toBe('ok');
  for (const key of ['s', 'Tab']) {
    const t = Date.now();
    await page.keyboard.press(CHORD);
    await inPaneMode(page, RES.termA);
    await page.keyboard.press(key);
    await outOfPaneMode(page);
    await ready(a);
    await page.waitForTimeout(300);
    expect(await typed(RES.termA, t), `${SECURE} ${key} typed in pane mode reached the shell`).toBe('');
    expect(await typed(RES.termB, t), SECURE).toBe('');
  }
});

test(`${SECURE} WB-05: Enter gives the selected pane the keys; entered by a terminal, h then Enter types nothing into the left pane`, async ({ page }) => {
  const { a, b } = await twoTerminals(page);
  const t0 = Date.now();
  await page.keyboard.press(CHORD);
  await page.keyboard.press('ArrowRight');
  await inPaneMode(page, RES.termB);
  await page.waitForTimeout(DWELL_MS + 100);
  await page.keyboard.press('Enter');
  await outOfPaneMode(page);
  await ready(b);
  await page.keyboard.type('xb');
  await expect.poll(() => typed(RES.termB, t0)).toBe('xb');
  expect(await typed(RES.termA, t0)).toBe('');

  // From termB (right): h would select termA (left) if it were bound.
  const t1 = Date.now();
  await page.keyboard.press(CHORD);
  await inPaneMode(page, RES.termB);
  await page.keyboard.press('h');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(500);
  await page.keyboard.type('ls');
  await page.waitForTimeout(500);
  expect(await typed(RES.termA, t1), `${SECURE} h, Enter after focus_out handed the left pane the keys`).toBe('');
  expect(await a.evaluate(() => document.hasFocus()), `${SECURE} the left pane has the keys`).toBe(false);
  await outOfPaneMode(page);
  await ready(b);
  await expect.poll(() => typed(RES.termB, t1)).toMatch(/^\r?ls$/);

  // Entered in the dashboard's own document: the full set, h selects.
  await workspace(page).evaluate((el) => (el as HTMLElement).focus());
  await page.keyboard.press(CHORD);
  await expect(box(page)).toHaveAttribute('data-pane-mode', 'd');
  await page.keyboard.press('h');
  await inPaneMode(page, RES.termA, 'full');
  await page.keyboard.press('Enter');
  await ready(a);
});

for (const key of ['x', '2', '%', '"', 'Shift+ArrowRight', 'z']) {
  test(`${SECURE} limited pane mode after a forged focus_out: ${key} only leaves`, async ({ page }) => {
    const { a } = await twoTerminals(page);
    const { first } = await secondWorkspace(page, a);
    const xa = await xOf(page, RES.termA);
    const xb = await xOf(page, RES.termB);
    const t = Date.now();
    await forge(a);
    await inPaneMode(page, RES.termA);
    await page.keyboard.press(key);
    await page.waitForTimeout(300);
    expect(await heads(page).count(), `${SECURE} ${key} after a forged focus_out closed, split or zoomed a pane`).toBe(2);
    expect(await currentWs(page), `${SECURE} ${key} after a forged focus_out switched the workspace`).toBe(first);
    await expect(slot(page, RES.termB), `${SECURE} ${key} after a forged focus_out zoomed`).toBeVisible();
    expect(await xOf(page, RES.termA), `${SECURE} ${key} after a forged focus_out moved a pane`).toBe(xa);
    expect(await xOf(page, RES.termB), `${SECURE} ${key} after a forged focus_out moved a pane`).toBe(xb);
    expect(await typed(RES.termA, t), `${SECURE} ${key} reached the shell`).toBe('');
    expect(await status(page).count(), `${SECURE} ${key} after a forged focus_out kept pane mode on`).toBe(0);
    await outOfPaneMode(page);
    await ready(a);
  });
}

test(`${SECURE} limited pane mode: Up, then Enter at once moves no keys; after a pause it does`, async ({ page }) => {
  const { a, b } = await twoTerminals(page);
  await forge(a);
  await inPaneMode(page, RES.termA);
  // A shell's history, typed as habit: the arrow, then Enter.
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
  expect(await b.evaluate(() => document.hasFocus()), `${SECURE} an immediate Enter gave the selected pane the keys`).toBe(false);
  await inPaneMode(page, RES.termB);
  await page.waitForTimeout(DWELL_MS);
  await page.keyboard.press('Enter');
  await outOfPaneMode(page);
  await ready(b);
});

test(`${SECURE} the chord pressed in the dashboard unlocks the full set; a script's chord does not`, async ({ page }) => {
  const { a } = await twoTerminals(page);
  await forge(a);
  await inPaneMode(page, RES.termA);
  // A synthetic chord in the dashboard's document: no unlock, it leaves.
  await page.evaluate(() =>
    window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', ctrlKey: true, shiftKey: true, bubbles: true })),
  );
  await page.evaluate(() =>
    window.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', code: 'Space', ctrlKey: true, shiftKey: true, bubbles: true })),
  );
  await page.waitForTimeout(300);
  expect(await status(page).count(), `${SECURE} a script's chord unlocked the full set`).toBe(0);
  await outOfPaneMode(page);
  await ready(a);
  await forge(a);
  await inPaneMode(page, RES.termA);
  await page.keyboard.press(CHORD);
  await inPaneMode(page, RES.termA, 'full');
  await page.keyboard.press('%');
  await expect(heads(page)).toHaveCount(3);
  await inPaneMode(page, 'empty', 'full');
  await page.keyboard.press('x');
  await expect(heads(page)).toHaveCount(2);
  await page.keyboard.press('Escape');
  await outOfPaneMode(page);
  await ready(a);
});

test('the full set: split, zoom, close and move', async ({ page }) => {
  const { a } = await twoTerminals(page);
  expect(await xOf(page, RES.termA)).toBeLessThan(await xOf(page, RES.termB));
  await page.keyboard.press(CHORD);
  await inPaneMode(page, RES.termA);
  await page.keyboard.press(CHORD);
  await inPaneMode(page, RES.termA, 'full');
  await page.keyboard.press('Shift+ArrowRight');
  await expect.poll(async () => (await xOf(page, RES.termA)) > (await xOf(page, RES.termB))).toBe(true);
  await inPaneMode(page, RES.termA, 'full');
  await page.keyboard.press('z');
  await expect(slot(page, RES.termB)).toBeHidden();
  await inPaneMode(page, RES.termA, 'full');
  await page.keyboard.press('z');
  await expect(slot(page, RES.termB)).toBeVisible();
  await page.keyboard.press('%');
  await expect(heads(page)).toHaveCount(3);
  await inPaneMode(page, 'empty', 'full');
  await expect(status(page)).toHaveText(/Enter to choose$/);
  await page.keyboard.press('x');
  await expect(heads(page)).toHaveCount(2);
  await page.keyboard.press('Escape');
  await outOfPaneMode(page);
  await ready(a);
});

test('the full set: 1-9 go to a workspace; Escape then gives the keys back only to a pane still shown', async ({ page }) => {
  const { a } = await twoTerminals(page);
  const { first, second } = await secondWorkspace(page, a);
  await page.keyboard.press(CHORD);
  await inPaneMode(page, RES.termA);
  await page.keyboard.press(CHORD);
  await inPaneMode(page, RES.termA, 'full');
  await page.keyboard.press('2');
  await expect.poll(() => currentWs(page)).toBe(second);
  await inPaneMode(page, 'empty', 'full');
  // termA is no longer shown: Escape leaves the keys on the Workspace (§6.3 rule 5).
  await page.keyboard.press('Escape');
  await outOfPaneMode(page);
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('Workspace');
  await hasKeys(a).toBe(false);
  await page.keyboard.press(CHORD);
  await page.keyboard.press('1');
  await expect.poll(() => currentWs(page)).toBe(first);
  await inPaneMode(page, RES.termA, 'full');
  await page.keyboard.press('Enter');
  await ready(a);
});

test(`${SECURE} WB-04, WB-11: a view-only guest's terminal enters pane mode, and the status carries the share's mark (it is named like the user's own "shell" on "alpha")`, async ({ page }) => {
  await setGlobalHooks(['panes']);
  await page.setViewportSize({ width: 1440, height: 900 });
  const t0 = Date.now();
  await openAsViewer(page);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('lem-rt view');
  await page.waitForTimeout(SETTLE_MS + 100);
  await activate(page, RES.termA);
  await hasKeys(f).toBe(true);
  await page.keyboard.press(CHORD);
  await expect.poll(() => status(page).count(), { message: `${SECURE} a view-only guest could not leave its terminal by the chord` }).toBe(1);
  await inPaneMode(page, RES.termA);
  await expect(status(page).getByTestId('guest-marker'), `${SECURE} a shared pane's status lacks its whose mark`).toBeVisible();
  await page.keyboard.press('Escape');
  await outOfPaneMode(page);
  await hasKeys(f).toBe(true);
  expect(await typed(RES.termA, t0), `${SECURE} a viewer's keys reached the shell`).toBe('');
});

test(`${SECURE} WB-02: an app frame's focus_out never enters pane mode, and what is typed next reaches no terminal`, async ({ page }) => {
  await setGlobalHooks(['panes']);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.termA);
  await head(page, RES.termA).getByRole('button', { name: 'Split right' }).click();
  await open(page, RES.a1);
  const term = await resourceFrame(page, RES.termA);
  await expect(term.locator('.lem-test-rows')).toContainText('$');
  const conn = await resourceFrame(page, RES.a1);
  const app = await contentFrame(page, RES.a1);
  await page.waitForTimeout(SETTLE_MS + 100);
  await activate(page, RES.a1);
  await hasKeys(conn).toBe(true);
  const xTerm = await xOf(page, RES.termA);
  const xApp = await xOf(page, RES.a1);
  // Pane mode recorded the moment it shows, however briefly.
  await page.evaluate(() => {
    const w = window as unknown as { __pm: number };
    w.__pm = 0;
    new MutationObserver(() => {
      if (document.querySelector('[data-pane-mode]') !== null) w.__pm++;
    }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['data-pane-mode'], childList: true });
  });
  const t0 = Date.now();
  // The app's script, in its connection frame's realm (it shares it) and in
  // its content: focus_out, status and bell to the dashboard.
  await conn.evaluate((d) => {
    for (const m of [{ v: 1, t: 'focus_out' }, { v: 1, t: 'status', s: 'blocked' }, { v: 1, t: 'bell' }]) parent.postMessage(m, d);
  }, D);
  await app.evaluate((d) => {
    for (const w of [parent, top]) w?.postMessage({ v: 1, t: 'focus_out' }, d);
  }, D);
  for (const key of ['l', 's', ' ', 'Enter', 'Tab', 'Enter']) await page.keyboard.press(key);
  await page.keyboard.type('ls\n');
  await page.waitForTimeout(800);
  expect(await page.evaluate(() => (window as unknown as { __pm: number }).__pm), `${SECURE} the app's focus_out entered pane mode`).toBe(0);
  await outOfPaneMode(page);
  expect(await typed(RES.termA, t0), `${SECURE} the app steered typing into the terminal`).toBe('');
  expect(await xOf(page, RES.termA), `${SECURE} the layout moved`).toBe(xTerm);
  expect(await xOf(page, RES.a1), `${SECURE} the layout moved`).toBe(xApp);
  await expect(slot(page, RES.termA)).toBeVisible();
});

test(`${SECURE} a terminal without the keys cannot enter pane mode: its focus_out is dropped`, async ({ page }) => {
  await setGlobalHooks(['panes']);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.termA);
  await head(page, RES.termA).getByRole('button', { name: 'Split right' }).click();
  await open(page, RES.a1);
  const term = await resourceFrame(page, RES.termA);
  await expect(term.locator('.lem-test-rows')).toContainText('$');
  const conn = await resourceFrame(page, RES.a1);
  await page.waitForTimeout(SETTLE_MS + 100);
  await activate(page, RES.a1);
  await hasKeys(conn).toBe(true);
  await forge(term);
  await page.waitForTimeout(300);
  await outOfPaneMode(page);
  await hasKeys(conn).toBe(true);
  // Given the keys, its focus_out is taken.
  await activate(page, RES.termA);
  await hasKeys(term).toBe(true);
  await forge(term);
  await inPaneMode(page, RES.termA);
  await page.keyboard.press('Escape');
  await hasKeys(term).toBe(true);
});
