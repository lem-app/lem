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

// Pane mode (ADR-0015 §6.4, §6.7; step 5, LEM_PANES on): the panes from the
// keyboard.
//
//   - WB-04: the chord (Ctrl+Shift+Space) in a terminal enters pane mode with
//     that pane selected; nothing reaches the engine; Ctrl+Space still sends
//     NUL.
//   - WB-05: in pane mode no key reaches any frame; an unbound key returns
//     the keys to the pane they came from; Enter gives them to the selected
//     pane; entered by a terminal's focus_out, h then Enter selects nothing.
//   - Split, zoom, close and move from the keyboard.
//   - WB-02: an app frame's focus_out (its connection frame's realm is app
//     script's) never enters pane mode, and what is typed next reaches no
//     terminal; a terminal not holding the keys cannot enter it either.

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

test.afterEach(async () => {
  await setGlobalHooks([]);
});

const CHORD = 'Control+Shift+Space';
/** Through the layout's settle before a press (Tiling.tsx SETTLE_MS). */
const SETTLE_MS = 300;

/** r's pane header (by resource: both terminals are "shell"). */
const head = (page: Page, r: Res) =>
  workspace(page).getByTestId('pane-head').filter({ has: page.getByTestId(`tab-${r.id}`) });
const line = (page: Page) => workspace(page).getByTestId('keys-line');
const box = (page: Page) => workspace(page).getByTestId('panes');
const slot = (page: Page, r: Res) => page.getByTestId(`slot-${r.id}`);

async function inPaneMode(page: Page, selected: Res | 'empty') {
  await expect(line(page)).toHaveAttribute('data-pane-mode', 'true');
  if (selected === 'empty') await expect(line(page)).toHaveText('Empty pane: Enter to choose');
  else await expect(head(page, selected)).toHaveAttribute('data-tone', 'active');
  // The keys are the dashboard's: no frame has them.
  expect(await page.evaluate(() => document.activeElement?.tagName), `${SECURE} a frame has the keys in pane mode`).not.toBe('IFRAME');
}

async function outOfPaneMode(page: Page) {
  await expect(line(page)).not.toHaveAttribute('data-pane-mode', 'true');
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
  expect.poll(() => f.evaluate(() => document.hasFocus() && document.activeElement?.tagName === "TEXTAREA"), { timeout: 5000 }).toBe(true);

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
  await expect(workspace(page).getByTestId('pane-head')).toHaveCount(2);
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

test(`${SECURE} WB-04: the chord in a terminal enters pane mode with that pane selected; it reaches no program; Ctrl+Space still sends NUL`, async ({ page }) => {
  const { a } = await twoTerminals(page);
  const t0 = Date.now() - 1000;
  await page.keyboard.type('ab');
  await page.keyboard.press('Control+Space');
  await expect.poll(() => typed(RES.termA, t0)).toBe('ab\u0000');
  const t1 = Date.now();
  await page.keyboard.press(CHORD);
  await inPaneMode(page, RES.termA);
  await expect(line(page)).toHaveText('"shell" on "alpha": Enter to type there');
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
  // Selected: the right pane; then keys with no binding.
  await page.keyboard.press('ArrowRight');
  await inPaneMode(page, RES.termB);
  await page.keyboard.press('ArrowLeft');
  await inPaneMode(page, RES.termA);
  await page.keyboard.press('ArrowRight');
  await inPaneMode(page, RES.termB);
  // A digit past the workspaces: no binding. The keys go back to termA, not
  // to the selected termB, and the digit reaches no one.
  await page.keyboard.press('7');
  await outOfPaneMode(page);
  await ready(a);
  await hasKeys(b).toBe(false);
  expect(await keysSeen(b), `${SECURE} a key typed in pane mode reached termB's frame`).toEqual([]);
  expect((await keysSeen(a)).slice(before.length).filter((k) => !k.startsWith('keyup:')), `${SECURE} a key typed in pane mode reached termA's frame`).toEqual([]);
  await page.waitForTimeout(300);
  expect(await typed(RES.termA, t0), `${SECURE} a key typed in pane mode reached termA's shell`).toBe('');
  expect(await typed(RES.termB, t0), `${SECURE} a key typed in pane mode reached termB's shell`).toBe('');
  // The keys typed after are termA's again.
  await page.keyboard.type('ok');
  await expect.poll(() => typed(RES.termA, t0)).toBe('ok');
  // Letters, Tab: the same.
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

test(`${SECURE} WB-05: Enter gives the selected pane the keys; entered by a terminal's focus_out, h then Enter types nothing into the left pane`, async ({ page }) => {
  const { a, b } = await twoTerminals(page);
  const t0 = Date.now();
  await page.keyboard.press(CHORD);
  await page.keyboard.press('ArrowRight');
  await inPaneMode(page, RES.termB);
  await page.keyboard.press('Enter');
  await outOfPaneMode(page);
  await ready(b);
  await page.keyboard.type("xb");
  await expect.poll(() => typed(RES.termB, t0)).toBe('xb');
  // The Enter itself reached no shell.
  expect(await typed(RES.termA, t0)).toBe('');

  // From termB (right): h would select termA (left) if it were bound.
  const t1 = Date.now();
  await page.keyboard.press(CHORD);
  await inPaneMode(page, RES.termB);
  // h and Enter as one would type them, then a command.
  await page.keyboard.press('h');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(500);
  await page.keyboard.type('ls');
  await page.waitForTimeout(500);
  expect(await typed(RES.termA, t1), `${SECURE} h, Enter after focus_out handed the left pane the keys`).toBe('');
  expect(await a.evaluate(() => document.hasFocus()), `${SECURE} the left pane has the keys`).toBe(false);
  await outOfPaneMode(page);
  // The keys are back in termB: h reached no shell (the Enter may have
  // come before termB's grid had them again).
  await ready(b);
  await expect.poll(() => typed(RES.termB, t1)).toMatch(/^\r?ls$/);

  // Entered in the dashboard's own document, h selects.
  await workspace(page).evaluate((el) => (el as HTMLElement).focus());
  await page.keyboard.press(CHORD);
  await expect(box(page)).toHaveAttribute('data-pane-mode', 'd');
  await page.keyboard.press('h');
  await inPaneMode(page, RES.termA);
  await page.keyboard.press('Enter');
  await hasKeys(a).toBe(true);
});

test('split, zoom, close and move from the keyboard', async ({ page }) => {
  const { a } = await twoTerminals(page);
  const heads = workspace(page).getByTestId('pane-head');
  // Move: termA to the right.
  expect(await xOf(page, RES.termA)).toBeLessThan(await xOf(page, RES.termB));
  await page.keyboard.press(CHORD);
  await page.keyboard.press('Shift+ArrowRight');
  await expect.poll(async () => (await xOf(page, RES.termA)) > (await xOf(page, RES.termB))).toBe(true);
  await inPaneMode(page, RES.termA);
  // Zoom and unzoom.
  await page.keyboard.press('z');
  await expect(slot(page, RES.termB)).toBeHidden();
  // Alone on screen, the pane is drawn as any pane; the line names it.
  await expect(line(page)).toHaveAttribute('data-pane-mode', 'true');
  await expect(line(page)).toHaveText('"shell" on "alpha": Enter to type there');
  await page.keyboard.press('z');
  await expect(slot(page, RES.termB)).toBeVisible();
  // Split: an empty pane beside termA, selected.
  await page.keyboard.press('%');
  await expect(heads).toHaveCount(3);
  await inPaneMode(page, 'empty');
  // Close it.
  await page.keyboard.press('x');
  await expect(heads).toHaveCount(2);
  await expect(line(page)).toHaveAttribute('data-pane-mode', 'true');
  // Escape: the keys back to termA.
  await page.keyboard.press('Escape');
  await outOfPaneMode(page);
  await hasKeys(a).toBe(true);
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
  // A compromised terminal's script (an xterm bug): focus_out while the app
  // has the keys.
  await term.evaluate((d) => parent.postMessage({ v: 1, t: 'focus_out' }, d), D);
  await page.waitForTimeout(300);
  await outOfPaneMode(page);
  await hasKeys(conn).toBe(true);
  // Given the keys, its focus_out is taken.
  await activate(page, RES.termA);
  await hasKeys(term).toBe(true);
  await term.evaluate((d) => parent.postMessage({ v: 1, t: 'focus_out' }, d), D);
  await inPaneMode(page, RES.termA);
  await page.keyboard.press('Escape');
  await hasKeys(term).toBe(true);
});

test('1-9 go to a workspace; Escape then gives the keys back only to a pane still shown', async ({ page }) => {
  const { a } = await twoTerminals(page);
  const current = () => page.locator('[data-ws-drop][data-current="true"]').first().getAttribute('data-ws-drop');
  const first = await current();
  // A second workspace, then back to the first, the keys in termA.
  await page.getByRole('button', { name: 'New workspace' }).first().click();
  await expect.poll(current).not.toBe(first);
  const second = await current();
  await page.locator(`[data-ws-drop="${first}"]`).first().click();
  await expect.poll(current).toBe(first);
  await page.waitForTimeout(SETTLE_MS + 100);
  await activate(page, RES.termA);
  await ready(a);
  await page.keyboard.press(CHORD);
  await inPaneMode(page, RES.termA);
  await page.keyboard.press('2');
  await expect.poll(current).toBe(second);
  await expect(line(page)).toHaveAttribute('data-pane-mode', 'true');
  await expect(line(page)).toHaveText('Empty pane: Enter to choose');
  // termA is no longer shown: Escape leaves the keys on the Workspace (§6.3 rule 5).
  await page.keyboard.press('Escape');
  await outOfPaneMode(page);
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('Workspace');
  await hasKeys(a).toBe(false);
  // Back with 1 and Enter: termA has them again.
  await page.keyboard.press(CHORD);
  await page.keyboard.press('1');
  await expect.poll(current).toBe(first);
  await inPaneMode(page, RES.termA);
  await page.keyboard.press('Enter');
  await ready(a);
});
