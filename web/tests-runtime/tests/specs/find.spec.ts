// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// navigator.platform is Linux in the harness's browsers, so the key is
// Ctrl+Shift+F on each; Cmd+F is left to the node test.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { GRID, ROWS_ON, shown } from '../lib/screen.ts';
import { RES, activateFrame, hostLog, open, resourceFrame, signIn } from '../lib/rt.ts';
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
  // No tmux here: xterm holds the scrollback itself, so no hint.
  await expect(f.locator('.lem-find-hint')).toBeHidden();
  // line-19 and line-190 to line-199: 11 matches.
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
  await field(f).fill('nowhere-at-all');
  await expect(count(f)).toHaveText('No matches');
  // Nothing typed in the bar reaches the shell, and the opening key sent no ^F.
  await page.waitForTimeout(500);
  expect(JSON.stringify(await typedSince(t0)), "the find field's keys reached the shell").toBe('""');
  await page.keyboard.press('Escape');
  await expect(bar(f)).toBeHidden();
  expect(await focusIs(f), 'Escape gave the keys back to the terminal').toBe('xterm');
  await page.keyboard.type('more\r');
  await expect(f.locator('.lem-test-rows')).toContainText('more-output-2');
  expect(await typedSince(t0)).toBe('more\r');
});

test('find in tmux\'s screen (the alternate screen): it says it searches what is on screen, and that the history closes it', async ({ page }) => {
  test.skip(ROWS_ON, 'tmux\'s alternate screen holds its shell and no history; the rows\' find is "rows: find on the alternate screen"');
  const f = await terminal(page);
  await page.keyboard.type('alt\r');
  await expect.poll(async () => (await shown(f)).screen).toBe('alternate');
  await page.keyboard.press('Control+Shift+F');
  await expect(bar(f)).toBeVisible();
  await expect(f.locator('.lem-find-hint')).toBeVisible();
  await expect(f.locator('.lem-find-hint')).toContainText('on screen');
  await expect(f.locator('.lem-find-hint')).toContainText('closes find');
  await page.keyboard.press('Escape');
});

test('rows: find on the alternate screen finds what a full-screen program shows, and selects it; no hint is needed', async ({ page }) => {
  test.skip(!ROWS_ON, 'the rows\' own: the machine finds on whichever screen shows');
  const f = await terminal(page);
  await page.keyboard.type('alt\r');
  await expect.poll(async () => (await shown(f)).screen).toBe('alternate');
  await page.keyboard.press('Control+Shift+F');
  await expect(bar(f)).toBeVisible();
  await expect(f.locator('.lem-find-hint')).toBeHidden();
  await page.keyboard.type('alt screen');
  await expect(count(f)).toHaveText(/1 of 1/);
  expect(await selected(f)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(bar(f)).toBeHidden();
});

test('find in a view: it opens, finds and selects, and sends nothing upstream', async ({ page }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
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
  expect(sent, 'a view sent something other than history requests').toEqual([]);
  expect(await typedSince(t0), 'a view typed').toBe('');
});

/** Dispatches a paste where the frame's focus is, as a menu or Ctrl+V would. */
const pasteHere = (f: Frame, text: string) =>
  f.evaluate((t) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', t);
    (document.activeElement ?? document.body).dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, text);

test('the history view opened under find (a wheel at tmux\'s prompt) closes find, and what was being typed into it reaches nothing: keys, Enter, a paste', async ({ page }) => {
  const f = await terminal(page);
  // tmux keeps its shell on the alternate screen; the rows' history is the primary screen's.
  if (!ROWS_ON) {
    await page.keyboard.type('alt\r');
    await expect(f.locator('.lem-test-rows')).toContainText('alt screen');
  }
  await page.keyboard.press('Control+Shift+F');
  await expect(bar(f)).toBeVisible();
  const t0 = Date.now();
  await page.keyboard.type('hist');
  const s = await f.locator(GRID).boundingBox();
  if (s === null) throw new Error('no screen');
  await page.mouse.move(s.x + s.width / 2, s.y + s.height / 2);
  await page.mouse.wheel(0, -120);
  await expect(f.locator('.lem-history')).toBeVisible();
  await expect(bar(f), "find stayed up over the history view (its field's keys would go to the view's listeners, and on to the shell)").toBeHidden();
  await page.keyboard.type('ory-12');
  await page.keyboard.press('Enter');
  await pasteHere(f, 'pasted-into-find');
  await page.keyboard.press('Backspace');
  await page.waitForTimeout(800);
  expect(JSON.stringify(await typedSince(t0)), 'keys meant for find reached the shell').toBe('""');
  // A click gives the view the keys again, and typing goes live.
  await page.mouse.click(s.x + s.width / 2, s.y + s.height / 2);
  await page.keyboard.press('z');
  await expect.poll(() => typedSince(t0)).toBe('z');
});

test('a wheel under find that opens no history view (a full-screen program: the engine says alt) leaves find as it was: its query, the keys in its field, nothing sent', async ({ page }) => {
  const f = await terminal(page);
  await page.keyboard.type('alt\r');
  await expect(f.locator('.lem-test-rows')).toContainText('alt screen');
  await page.keyboard.type('fullscreen\r');
  await expect(f.locator('.lem-test-rows')).toContainText('full screen');
  await page.keyboard.press('Control+Shift+F');
  await expect(bar(f)).toBeVisible();
  const t0 = Date.now();
  await page.keyboard.type('hist');
  const s = await f.locator(GRID).boundingBox();
  if (s === null) throw new Error('no screen');
  await page.mouse.move(s.x + s.width / 2, s.y + s.height / 2);
  await page.mouse.wheel(0, -120);
  // tmux's engine is asked and says alt; the rows know the screen and ask nothing.
  if (!ROWS_ON) await expect.poll(async () => (await hostLog('history')).filter((l) => l.at >= t0 && l.op === 1).length, { message: 'the wheel asked for the history' }).toBe(1);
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
  // With the rows the wheel is the program's, as cursor keys; the keys typed are find's still.
  if (ROWS_ON) expect(await typedSince(t0), 'keys meant for find reached the shell').toMatch(/^(\x1b\[A|\x1bOA)*$/);
  else expect(JSON.stringify(await typedSince(t0)), 'keys meant for find reached the shell').toBe('""');
});

test('the history view opened under find, then wheeled back down: find comes back with its query and the keys, and nothing typed reaches the shell', async ({ page }) => {
  const f = await terminal(page);
  // tmux keeps its shell on the alternate screen; the rows' history is the primary screen's.
  if (!ROWS_ON) {
    await page.keyboard.type('alt\r');
    await expect(f.locator('.lem-test-rows')).toContainText('alt screen');
  }
  await page.keyboard.press('Control+Shift+F');
  await expect(bar(f)).toBeVisible();
  const t0 = Date.now();
  await page.keyboard.type('hist');
  const s = await f.locator(GRID).boundingBox();
  if (s === null) throw new Error('no screen');
  await page.mouse.move(s.x + s.width / 2, s.y + s.height / 2);
  await page.mouse.wheel(0, -120);
  await expect(f.locator('.lem-history')).toBeVisible();
  await expect(bar(f), 'find stayed up over the history view').toBeHidden();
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
  expect(JSON.stringify(await typedSince(t0)), 'keys meant for find reached the shell').toBe('""');
});

test('find\'s field keeps its copy (the field\'s own text, not the terminal\'s selection), and a reconnect leaves the focus in it', async ({ page }) => {
  await page.context().addInitScript(() => {
    const w = window as unknown as { __copies: string[] };
    w.__copies = [];
    // Kept so the test can close them as a dropped network would.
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
  expect(await f.evaluate(() => (window as unknown as { __copies: string[] }).__copies), "a copy in find's field took the terminal's selection").toEqual([]);
  // Closing the peer connections plays a dropped network; the dashboard
  // reconnects on its own.
  const syns = (await hostLog('syn')).length;
  await f.evaluate(() => {
    for (const pc of (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs) pc.close();
  });
  await expect.poll(async () => (await hostLog('syn')).length, { message: 'the dashboard reconnected', timeout: 20000 }).toBeGreaterThan(syns);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await page.waitForTimeout(300);
  await expect(bar(f)).toBeVisible();
  expect(await focusIs(f), "a reconnect took the focus from find's field (the next keys would go to the shell)").toBe('find');
});
