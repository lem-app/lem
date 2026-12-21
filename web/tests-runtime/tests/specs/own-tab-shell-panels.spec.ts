// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { expect, test, type Frame, type Page } from '@playwright/test';
import { RES, U1, U2, hostLog, setGlobalHooks, signIn } from '../lib/rt.ts';
import { guestOf, live, refusalOver, shellAt, tabRt as rt, tabState } from '../lib/tab-shell.ts';
import { seedPins } from '../lib/pins.ts';
import { hookContext } from '../lib/term-hook.ts';

// The dashboard opens the owner's tab only for a machine this browser linked: the context holds
// the pins the link would have stored.
test.beforeEach(async ({ context }) => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  await rt('reset');
  await seedPins(context);
});

test.afterEach(async () => {
  await setGlobalHooks([]);
});

// Chromium routes a press into an out-of-process frame by the regions it last
// drew, not by the DOM: a backdrop not yet drawn does not stop it. Three
// frames: the change committed, drawn, and its hit regions updated.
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

// The keys are given back a moment after the panel closes; a key typed in
// that moment lands in the shell, where it does nothing.
async function termHasKeys(p: Page, f: Frame): Promise<boolean> {
  const shell = await p.evaluate(() => document.activeElement instanceof HTMLIFrameElement);
  if (!shell) return false;
  return f.evaluate(() => document.hasFocus() && document.activeElement?.classList.contains('xterm-helper-textarea') === true);
}

for (const opener of ['More', 'the whose mark'] as const) {
  test(`${opener} over a terminal: the press that closes it does nothing in the terminal, and the keys go back to it`, async ({ page, context }) => {
    test.fixme(opener === 'the whose mark', 'guests are refused until sharing works with browser keys');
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
    let t0 = Date.now();
    await button.click();
    await expect(panel).toBeVisible();
    await p.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await expect.poll(() => termHasKeys(p, f), { message: `the keys did not go back to the terminal after ${opener}` }).toBe(true);
    await p.keyboard.type('x');
    await expect.poll(() => typed(t0), { message: `the keys did not go back to the terminal after ${opener}` }).toBe('x');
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

// The user's own line is never in the presence panel.
async function panelOf(p: Page, first: string) {
  await p.getByTestId('tab-presence').click({ timeout: 30_000 });
  const line = (name: string) => p.getByTestId('tab-presence-line').filter({ hasText: name });
  await expect(line(first)).toBeVisible();
  return line;
}

test("the owner's tab stops only the share of the line pressed, once armed", async ({ page, context }) => {
  await rt('presence', { attached_by: AT_TERM });
  await signIn(page);
  const p = await shellAt(context, RES.termA);
  await live(p);
  const line = await panelOf(p, 'Bob');
  await expect(line('Bob')).not.toContainText('owner');
  await expect(line('Carol').getByTestId('tab-stop-sharing'), 'a line with no share offers Stop sharing').toHaveCount(0);
  const stop = line('Bob').getByRole('button', { name: 'Stop sharing with Bob' });
  // The panel just opened: pressed at once, nothing (forced past aria-disabled).
  await stop.click({ force: true });
  await p.waitForTimeout(300);
  expect((await tabState()).revokes, 'Stop sharing took a click before it was armed').toEqual([]);
  await refusalOver(stop);
  await stop.click();
  await expect.poll(async () => (await tabState()).revokes).toEqual([SHARE_TERM]);
  await p.waitForTimeout(500);
  expect((await tabState()).revokes, "another share than the line's was stopped").toEqual([SHARE_TERM]);
});

test("a guest's tab marks the owner, and never offers Stop sharing, even when an answer lists shares", async ({ page, context }) => {
  await guestOf(context);
  // A CP that wrongly lists a share to a guest, on a line the guest sees.
  await rt('presence', {
    attached_by: AT_TERM,
    leak_shares: [{ id: SHARE_TERM, grantee_id: CAROL, grantee_name: 'Carol', role: 'terminal.viewer', state: 'active' }],
  });
  await signIn(page, 'u2');
  const p = await shellAt(context, RES.termA, '/__lem/tab/start', U2);
  await expect(p.getByTestId('tab-bar')).toBeVisible({ timeout: 30_000 });
  // A guest's tab connects to nothing yet, and the bar is drawn again when it says so: the panel
  // is opened once it has, or that redraw closes it.
  await expect(p.getByTestId('tab-status')).toHaveAttribute('data-status', 'failed', { timeout: 30_000 });
  const line = await panelOf(p, 'Ada');
  await expect(line('Ada')).toContainText('owner');
  await expect(line('Carol')).not.toContainText('owner');
  await p.waitForTimeout(1500);
  await expect(p.getByTestId('tab-stop-sharing'), "a guest's tab offers Stop sharing").toHaveCount(0);
  expect((await tabState()).revokes).toEqual([]);
});
