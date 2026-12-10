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

// Lem's tab shell (ADR-0014 build step 4): the dashboard build's
// dist/__lem/tab, served on t<core> hosts by the fake CP's own-tab module
// (fakecp/tabs.mjs) with the tab API, while the global hooks "own-tab" and
// "lem-shell" are on. The dashboard's /tab/<label> is its own page (step 5,
// TabOpenPage): with no Workspace intent it asks, and its Open is armed.
//
// More, the whose mark's panel and the presence panel: what a press opens,
// what closes it, where the keys go after, and Stop sharing.

import { expect, test, type Frame, type Page } from '@playwright/test';
import { RES, SECURE, U1, U2, hostLog, setGlobalHooks, signIn } from '../lib/rt.ts';
import { guestOf, live, refusalOver, shellAt, tabRt as rt, tabState } from '../lib/tab-shell.ts';
import { hookContext } from '../lib/term-hook.ts';

test.beforeEach(async () => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  await rt('reset');
});

test.afterEach(async () => {
  await setGlobalHooks([]);
});

/** What the page last changed is on the screen. Chromium sends a press
 * into an out-of-process frame by the regions it last drew (the
 * compositor's hit test), not by the DOM: a backdrop in the DOM but not yet
 * drawn does not stop it. A person presses what they see, so never in that
 * window; a test must wait for the drawing as they do. Three frames: the
 * change committed, drawn, and its regions the browser's. */
async function drawn(p: Page): Promise<void> {
  await p.evaluate(
    () =>
      new Promise<void>((done) => {
        let n = 0;
        const tick = () => (++n >= 3 ? done() : requestAnimationFrame(tick));
        requestAnimationFrame(tick);
      }),
  );
}

/** The terminal has the keys: its frame is the shell's focus, and in its
 * own page its input is. The give is a focus and a message into the
 * frame's process (FrameHost.focus), done a moment after the panel closes:
 * a key typed in that moment lands in the shell, where it does nothing. */
async function termHasKeys(p: Page, f: Frame): Promise<boolean> {
  const shell = await p.evaluate(() => document.activeElement instanceof HTMLIFrameElement);
  if (!shell) return false;
  return f.evaluate(() => document.hasFocus() && document.activeElement?.classList.contains('xterm-helper-textarea') === true);
}

for (const opener of ['More', 'the whose mark'] as const) {
  test(`TS-10e: ${opener} over a terminal: the press that closes it does nothing in the terminal, and the keys go back to it`, async ({ page, context }) => {
    // The screen's rows as text (lib/term-hook.ts).
    await hookContext(context);
    const mark = opener === 'the whose mark';
    if (mark) {
      await guestOf(context);
      await signIn(page, 'u2');
    } else await signIn(page);
    const p = await shellAt(context, RES.termA, '/__lem/tab/start', mark ? U2 : U1);
    await live(p);
    await p.setViewportSize({ width: 390, height: 844 });
    const button = p.getByTestId(mark ? 'tab-shared-mark' : 'tab-more');
    const panel = p.getByTestId(mark ? 'tab-shared-panel' : 'tab-more-panel');
    let term: Frame | undefined;
    await expect.poll(() => (term = p.frames().find((x) => x.url().includes('/__bb/term'))) !== undefined, { timeout: 30_000 }).toBe(true);
    const f = term as Frame;
    await expect(f.locator('.lem-test-rows')).toContainText('$');
    await f.locator('.xterm').click();
    // A program that tracks the mouse: a press in the terminal would reach it.
    await p.keyboard.type('mouse\r');
    await expect(f.locator('.lem-test-rows')).toContainText('mouse on');
    const typed = async (t0: number) =>
      (await hostLog('stdin'))
        .filter((l) => l.at >= t0 && l.terminal === RES.termA.id)
        .map((l) => String(l.data))
        .join('');
    // Opened with the terminal holding the keys, closed by Escape: typing goes on with no tap.
    let t0 = Date.now();
    await button.click();
    await expect(panel).toBeVisible();
    await p.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await expect.poll(() => termHasKeys(p, f), { message: `the keys did not go back to the terminal after ${opener}` }).toBe(true);
    await p.keyboard.type('x');
    await expect.poll(() => typed(t0), { message: `the keys did not go back to the terminal after ${opener}` }).toBe('x');
    // Closed by a press on the terminal's area, once the panel is on the
    // screen: the press closes it and goes no further.
    t0 = Date.now();
    await button.click();
    await expect(panel).toBeVisible();
    await drawn(p);
    const area = await p.getByTestId('tab-frame').boundingBox();
    if (area === null) throw new Error('the frame has no box');
    await p.mouse.click(area.x + area.width / 2, area.y + area.height / 2);
    await expect(panel).toBeHidden();
    await p.waitForTimeout(500);
    expect(await typed(t0), `the press that closed ${opener} reached the program`).toBe('');
    await expect.poll(() => termHasKeys(p, f), { message: `the keys did not go back to the terminal after ${opener}` }).toBe(true);
    await p.keyboard.type('y');
    await expect.poll(() => typed(t0), { message: `the keys did not go back to the terminal after ${opener}` }).toBe('y');
  });
}

const SHARE_TERM = 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1';
const CAROL = 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U3';
const AT_TERM = [
  { user_id: U1, mode: 'control', name: 'Ada' },
  { user_id: U2, mode: 'control', name: 'Bob' },
  { user_id: CAROL, mode: 'view', name: 'Carol' },
];

/** The presence panel, opened (the user's own line is never in it): its
 * lines by name. */
async function panelOf(p: Page, first: string) {
  await p.getByTestId('tab-presence').click({ timeout: 30_000 });
  const line = (name: string) => p.getByTestId('tab-presence-line').filter({ hasText: name });
  await expect(line(first)).toBeVisible();
  return line;
}

test("TS-15: the owner's tab stops only the share of the line pressed, once armed", async ({ page, context }) => {
  await rt('presence', { attached_by: AT_TERM });
  await signIn(page);
  const p = await shellAt(context, RES.termA);
  await live(p);
  const line = await panelOf(p, 'Bob');
  await expect(line('Bob')).not.toContainText('owner');
  // Only the line whose user is a share's grantee; never someone with no
  // share of this resource.
  await expect(line('Carol').getByTestId('tab-stop-sharing'), `${SECURE} a line with no share offers Stop sharing`).toHaveCount(0);
  const stop = line('Bob').getByRole('button', { name: 'Stop sharing with Bob' });
  // The panel just opened: pressed at once, nothing (forced past aria-disabled).
  await stop.click({ force: true });
  await p.waitForTimeout(300);
  expect((await tabState()).revokes, `${SECURE} Stop sharing took a click before it was armed`).toEqual([]);
  await refusalOver(stop);
  await stop.click();
  await expect.poll(async () => (await tabState()).revokes).toEqual([SHARE_TERM]);
  await p.waitForTimeout(500);
  expect((await tabState()).revokes, `${SECURE} another share than the line's was stopped`).toEqual([SHARE_TERM]);
});

test("TS-16: a guest's tab marks the owner, and never offers Stop sharing, even when an answer lists shares", async ({ page, context }) => {
  await guestOf(context);
  // A CP that wrongly lists a share to a guest, tied to a line the guest
  // sees (Carol's; the user's own line is never in the panel).
  await rt('presence', {
    attached_by: AT_TERM,
    leak_shares: [{ id: SHARE_TERM, grantee_id: CAROL, grantee_name: 'Carol', role: 'terminal.viewer', state: 'active' }],
  });
  await signIn(page, 'u2');
  const p = await shellAt(context, RES.termA, '/__lem/tab/start', U2);
  await expect(p.getByTestId('tab-bar')).toBeVisible({ timeout: 30_000 });
  const line = await panelOf(p, 'Ada');
  await expect(line('Ada')).toContainText('owner');
  await expect(line('Carol')).not.toContainText('owner');
  await p.waitForTimeout(1500);
  await expect(p.getByTestId('tab-stop-sharing'), `${SECURE} a guest's tab offers Stop sharing`).toHaveCount(0);
  expect((await tabState()).revokes).toEqual([]);
});
