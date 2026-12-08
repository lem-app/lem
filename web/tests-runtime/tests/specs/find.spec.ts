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

// Find in the terminal (term.js, Find): Ctrl+Shift+F opens a bar in the
// frame that searches what xterm holds, steps through the matches with a
// count, and gives the keys back to the terminal on Escape. Nothing typed
// in it reaches the shell, and in a view it works and sends nothing. (In
// the harness's browsers navigator.platform is Linux, so the key is
// Ctrl+Shift+F on each; Cmd+F is the node test's.)

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, SECURE, activateFrame, hostLog, open, resourceFrame, signIn } from '../lib/rt.ts';
import { selected } from '../lib/term-hook.ts';
import { openAsViewer } from '../lib/viewer.ts';

const typedSince = async (t0: number) =>
  (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).map((l) => String(l.data)).join('');

async function terminal(page: Page): Promise<Frame> {
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  return f;
}

const bar = (f: Frame) => f.getByRole('search');
const field = (f: Frame) => f.getByRole('textbox', { name: 'Find in terminal' });
const count = (f: Frame) => f.locator('.lem-find-count');
const selection = (f: Frame) =>
  f.evaluate(() => (window as unknown as { __lemT: { term: { getSelection(): string } } }).__lemT.term.getSelection());
const focusIs = (f: Frame) =>
  f.evaluate(() => {
    const a = document.activeElement;
    return a?.classList.contains('xterm-helper-textarea') ? 'xterm' : a instanceof HTMLInputElement ? 'find' : a?.tagName ?? 'none';
  });

test('find: Ctrl+Shift+F opens the bar over the terminal; matches counted, stepped through and selected; Escape gives the keys back', async ({ page }) => {
  const f = await terminal(page);
  await page.keyboard.type('lines\r');
  await expect(f.locator('.lem-test-rows')).toContainText('line-200');
  const t0 = Date.now();
  await page.keyboard.press('Control+Shift+F');
  await expect(bar(f)).toBeVisible();
  expect(await focusIs(f)).toBe('find');
  // The plain screen (no tmux here): xterm holds the scrollback, so no hint.
  await expect(f.locator('.lem-find-hint')).toBeHidden();
  // line-19 and line-190 to line-199, 200 lines up the scrollback.
  await page.keyboard.type('line-19');
  await expect(count(f)).toHaveText(/^\d+ of 11$/);
  expect(await selection(f)).toBe('line-19');
  const first = await count(f).textContent();
  await page.keyboard.press('Enter');
  await expect(count(f)).not.toHaveText(first ?? '');
  await page.keyboard.press('Shift+Enter');
  await expect(count(f)).toHaveText(first ?? '');
  await f.getByRole('button', { name: 'Next match' }).click();
  await expect(count(f)).not.toHaveText(first ?? '');
  // No match.
  await field(f).fill('nowhere-at-all');
  await expect(count(f)).toHaveText('No matches');
  // What was typed in the bar went nowhere: not to the shell, and the key
  // that opened it was no ^F.
  await page.waitForTimeout(500);
  expect(JSON.stringify(await typedSince(t0)), `${SECURE} the find field's keys reached the shell`).toBe('""');
  await page.keyboard.press('Escape');
  await expect(bar(f)).toBeHidden();
  expect(await focusIs(f), 'Escape gave the keys back to the terminal').toBe('xterm');
  await page.keyboard.type('more\r');
  await expect(f.locator('.lem-test-rows')).toContainText('more-output-2');
  expect(await typedSince(t0)).toBe('more\r');
});

test('find in tmux\'s screen (the alternate screen): it says it searches what is on screen, and that the history closes it', async ({ page }) => {
  const f = await terminal(page);
  await page.keyboard.type('alt\r');
  await expect.poll(() => f.evaluate(() => (window as unknown as { __lemT: { term: { buffer: { active: { type: string } } } } }).__lemT.term.buffer.active.type)).toBe('alternate');
  await page.keyboard.press('Control+Shift+F');
  await expect(bar(f)).toBeVisible();
  await expect(f.locator('.lem-find-hint')).toBeVisible();
  await expect(f.locator('.lem-find-hint')).toContainText('on screen');
  await expect(f.locator('.lem-find-hint')).toContainText('closes find');
  await page.keyboard.press('Escape');
});

test('[secure] find in a view: it opens, finds and selects, and sends nothing upstream', async ({ page }) => {
  const t0 = Date.now();
  await openAsViewer(page);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('lem-rt view');
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await page.keyboard.press('Control+Shift+F');
  await expect(bar(f)).toBeVisible();
  await page.keyboard.type('view');
  await expect(count(f)).toHaveText(/ of |matches/);
  expect(await selected(f)).toBe(true);
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  await expect(bar(f)).toBeHidden();
  await page.waitForTimeout(800);
  const sent = (await hostLog('view-in')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id && l.tag !== 6);
  expect(sent, `${SECURE} a view sent something other than history requests`).toEqual([]);
  expect(await typedSince(t0), `${SECURE} a view typed`).toBe('');
});

/** A paste of text at whatever has the frame's focus, as a menu's or Ctrl+V's would come. */
const pasteHere = (f: Frame, text: string) =>
  f.evaluate((t) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', t);
    (document.activeElement ?? document.body).dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, text);

test('[secure] the history view opened under find (a wheel at tmux\'s prompt) closes find, and what was being typed into it reaches nothing: keys, Enter, a paste', async ({ page }) => {
  const f = await terminal(page);
  await page.keyboard.type('alt\r');
  await expect(f.locator('.lem-test-rows')).toContainText('alt screen');
  await page.keyboard.press('Control+Shift+F');
  await expect(bar(f)).toBeVisible();
  const t0 = Date.now();
  await page.keyboard.type('hist');
  const s = await f.locator('.xterm-screen').boundingBox();
  if (s === null) throw new Error('no screen');
  await page.mouse.move(s.x + s.width / 2, s.y + s.height / 2);
  await page.mouse.wheel(0, -120);
  await expect(f.locator('.lem-history')).toBeVisible();
  await expect(bar(f), `${SECURE} find stayed up over the history view (its field's keys would go to the view's listeners, and on to the shell)`).toBeHidden();
  // The user goes on typing the search, ends it with Enter, pastes.
  await page.keyboard.type('ory-12');
  await page.keyboard.press('Enter');
  await pasteHere(f, 'pasted-into-find');
  await page.keyboard.press('Backspace');
  await page.waitForTimeout(800);
  expect(JSON.stringify(await typedSince(t0)), `${SECURE} keys meant for find reached the shell`).toBe('""');
  // Clicked, the view has the keys again (typing goes live, as before).
  await page.mouse.click(s.x + s.width / 2, s.y + s.height / 2);
  await page.keyboard.press('z');
  await expect.poll(() => typedSince(t0)).toBe('z');
});

test('[secure] a wheel under find that opens no history view (a full-screen program: the engine says alt) leaves find as it was: its query, the keys in its field, nothing sent', async ({ page }) => {
  const f = await terminal(page);
  await page.keyboard.type('alt\r');
  await expect(f.locator('.lem-test-rows')).toContainText('alt screen');
  await page.keyboard.type('fullscreen\r');
  await expect(f.locator('.lem-test-rows')).toContainText('full screen');
  await page.keyboard.press('Control+Shift+F');
  await expect(bar(f)).toBeVisible();
  const t0 = Date.now();
  await page.keyboard.type('hist');
  const s = await f.locator('.xterm-screen').boundingBox();
  if (s === null) throw new Error('no screen');
  await page.mouse.move(s.x + s.width / 2, s.y + s.height / 2);
  await page.mouse.wheel(0, -120);
  // Asked for, and refused.
  await expect.poll(async () => (await hostLog('history')).filter((l) => l.at >= t0 && l.op === 1).length, { message: 'the wheel asked for the history' }).toBe(1);
  await page.waitForTimeout(500);
  await expect(f.locator('.lem-history')).toBeHidden();
  await expect(bar(f), 'find went, with no history view to show').toBeVisible();
  await expect(field(f)).toHaveValue('hist');
  expect(await focusIs(f), 'the keys left find').toBe('find');
  await page.keyboard.type('ory');
  await page.keyboard.press('Enter');
  await pasteHere(f, '-pasted');
  await expect(field(f)).toHaveValue('history');
  await page.waitForTimeout(500);
  expect(JSON.stringify(await typedSince(t0)), `${SECURE} keys meant for find reached the shell`).toBe('""');
});

test('[secure] the history view opened under find, then wheeled back down: find comes back with its query and the keys, and nothing typed reaches the shell', async ({ page }) => {
  const f = await terminal(page);
  await page.keyboard.type('alt\r');
  await expect(f.locator('.lem-test-rows')).toContainText('alt screen');
  await page.keyboard.press('Control+Shift+F');
  await expect(bar(f)).toBeVisible();
  const t0 = Date.now();
  await page.keyboard.type('hist');
  const s = await f.locator('.xterm-screen').boundingBox();
  if (s === null) throw new Error('no screen');
  await page.mouse.move(s.x + s.width / 2, s.y + s.height / 2);
  await page.mouse.wheel(0, -120);
  await expect(f.locator('.lem-history')).toBeVisible();
  await expect(bar(f), `${SECURE} find stayed up over the history view`).toBeHidden();
  // Back down past the bottom: live again, and find with it.
  await f.evaluate(() => {
    const hv = document.querySelector('.lem-history') as HTMLElement;
    hv.scrollTop = 0;
  });
  for (let i = 0; i < 6; i++) await page.mouse.wheel(0, 120);
  await expect(f.locator('.lem-history')).toBeHidden();
  await expect(bar(f), 'find came back as the view closed').toBeVisible();
  await expect(field(f)).toHaveValue('hist');
  expect(await focusIs(f), "the keys are find's again").toBe("find");
  await page.keyboard.type('X');
  await page.keyboard.press('Enter');
  await expect(field(f)).toHaveValue('X');
  await page.waitForTimeout(500);
  expect(JSON.stringify(await typedSince(t0)), `${SECURE} keys meant for find reached the shell`).toBe('""');
});

test('[secure] find\'s field keeps its copy (the field\'s own text, not the terminal\'s selection), and a reconnect leaves the focus in it', async ({ page }) => {
  await page.context().addInitScript(() => {
    const w = window as unknown as { __copies: string[] };
    w.__copies = [];
    // Each peer connection the frame makes, to close it as a dropped network would.
    const pcs: RTCPeerConnection[] = [];
    (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs = pcs;
    const P = window.RTCPeerConnection;
    if (P !== undefined) {
      window.RTCPeerConnection = class extends P {
        constructor(...a: ConstructorParameters<typeof RTCPeerConnection>) {
          super(...a);
          pcs.push(this);
        }
      };
    }
    const set = DataTransfer.prototype.setData;
    DataTransfer.prototype.setData = function (this: DataTransfer, type: string, data: string) {
      w.__copies.push(data);
      set.call(this, type, data);
    };
  });
  const f = await terminal(page);
  await page.keyboard.type('lines\r');
  await expect(f.locator('.lem-test-rows')).toContainText('line-200');
  await page.keyboard.press('Control+Shift+F');
  await page.keyboard.type('line-19');
  await expect(count(f)).toHaveText(/ of /);
  expect(await selected(f), 'find selected the match').toBe(true);
  await field(f).selectText();
  await page.keyboard.press('Control+C');
  await page.waitForTimeout(300);
  expect(await f.evaluate(() => (window as unknown as { __copies: string[] }).__copies), `${SECURE} a copy in find's field took the terminal's selection`).toEqual([]);
  // A reconnect while find is open: the focus stays in its field.
  // The host ends the connection (its peer connection closed, as a dropped
  // network does) and the dashboard reconnects on its own: the keys stay in
  // the frame, and in find's field.
  const syns = (await hostLog('syn')).length;
  await f.evaluate(() => {
    for (const pc of (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs) pc.close();
  });
  await expect.poll(async () => (await hostLog('syn')).length, { message: 'the dashboard reconnected', timeout: 20000 }).toBeGreaterThan(syns);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await page.waitForTimeout(300);
  await expect(bar(f)).toBeVisible();
  expect(await focusIs(f), `${SECURE} a reconnect took the focus from find's field (the next keys would go to the shell)`).toBe('find');
});
