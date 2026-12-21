// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// An agent's session calls its terminal's owner while Lem is open: the pane's state, the mark on
// the pane and its workspace, the number in the tab's title and one notification in the
// dashboard's own words, whose press shows the terminal. A guest is never called for what the
// agent asks the owner. Notification and visibility are stand-ins in the dashboard's window.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, activateFrame, notificationsOn, open, resourceFrame, tab, workspace } from '../lib/rt.ts';
import { openAsViewer } from '../lib/viewer.ts';
import { agent, state, terminal, type Event } from '../lib/agent.ts';

interface Spy {
  notes: string[];
  hidden: boolean;
  focused: boolean;
}

async function standIns(page: Page): Promise<void> {
  await page.context().addInitScript((d) => {
    if (location.origin !== d) return;
    const w = window as unknown as { __spy: Spy; __made: N[] };
    w.__spy = { notes: [], hidden: false, focused: true };
    w.__made = [];
    class N {
      onclick: (() => void) | null = null;
      constructor(title: string, opts?: NotificationOptions) {
        w.__spy.notes.push(`${title}|${opts?.body ?? ''}`);
        w.__made.push(this);
      }
      close(): void {}
      static permission: NotificationPermission = 'granted';
      static requestPermission(): Promise<NotificationPermission> {
        return Promise.resolve('granted');
      }
    }
    Object.defineProperty(window, 'Notification', { value: N, configurable: true });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (w.__spy.hidden ? 'hidden' : 'visible') });
    // The window in use or not, as the test says, and with no event: a headless browser's window
    // is always the one in use.
    const real = document.hasFocus.bind(document);
    Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => w.__spy.focused && real() });
  }, D);
}

const notes = (page: Page) => page.evaluate(() => (window as unknown as { __spy: Spy }).__spy.notes);
const setHidden = (page: Page, hidden: boolean) =>
  page.evaluate((h) => {
    (window as unknown as { __spy: Spy }).__spy.hidden = h;
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);

const setFocused = (page: Page, focused: boolean) =>
  page.evaluate((v) => {
    (window as unknown as { __spy: Spy }).__spy.focused = v;
  }, focused);

const head = (page: Page, r: typeof RES.termA | typeof RES.termB) =>
  workspace(page).getByTestId('pane-head').filter({ has: page.getByTestId(`tab-${r.id}`) });
const stateOf = (page: Page) => head(page, RES.termA).getByTestId('term-state');

const SECRET = 'rm -rf build && echo NEVER-IN-A-NOTIFICATION';
const approval: Event = {
  kind: 'approval', id: 'p1', at: 1, tool: 't1', name: 'Bash', input: { command: SECRET }, reason: SECRET, state: 'open', choices: ['allow', 'deny'],
};
const waiting = state('waiting', { waiting_for: 'permission' });

test.beforeEach(() => agent.on());
test.afterEach(() => agent.off());

test("the owner: the pane says working, needs you and done; away, the terminal and its workspace are marked, the title counts it, and one notification in fixed words leads to it", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await standIns(page);
  await agent.can('send', 'queue', 'interrupt', 'decide');
  await agent.session();
  const fa = await terminal(page);
  // Found idle as the page opens: not a turn that ended.
  await agent.say(state('idle'));
  await expect(stateOf(page)).toHaveAttribute('data-state', 'idle');
  await agent.say(state('busy'));
  await expect(stateOf(page)).toHaveAttribute('data-state', 'working');
  await notificationsOn(page);
  // Another terminal in a workspace of its own, so the agent's is not the one shown.
  await open(page, RES.termB);
  await expect((await resourceFrame(page, RES.termB)).locator('.lem-test-rows')).toContainText('$');
  const entries = page.getByTestId('workspace-list-sidebar').locator('[data-ws-entry]');
  await expect(entries).toHaveCount(2);
  await expect(head(page, RES.termA)).toHaveCount(0);
  await setHidden(page, true);
  await agent.say(approval, waiting);
  await expect(entries.nth(0).getByTestId('ws-attention')).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => notes(page), { timeout: 10_000 }).toHaveLength(1);
  const [note] = await notes(page);
  expect(note).toMatch(/^Lem\|shell on [^:]+: Needs you$/);
  expect(note, "the agent's words in a notification").not.toContain('NEVER');
  expect(await page.title()).toBe('(1) Lem');
  // The press shows the terminal that waits.
  await page.evaluate(() => (window as unknown as { __made: { onclick: (() => void) | null }[] }).__made[0]?.onclick?.());
  await expect(stateOf(page)).toHaveAttribute('data-state', 'blocked');
  await setHidden(page, false);
  // The keys are on the pane's name, not in the terminal: taking the pane is looking at it.
  await expect(entries.nth(0).getByTestId('ws-attention')).toBeVisible();
  await activateFrame(page, fa);
  await fa.locator('.xterm').click();
  await expect(entries.getByTestId('ws-attention')).toHaveCount(0);
  await expect.poll(() => page.title()).toBe('Lem');
  await agent.say({ ...approval, state: 'allowed' }, state('busy'));
  await expect(stateOf(page)).toHaveAttribute('data-state', 'working');
  await agent.say(state('idle'));
  await expect(stateOf(page)).toHaveAttribute('data-state', 'done');
});

test('away and back with the keys left in the terminal, and no event told to the page: the mark, the count and the badge go', async ({ page }) => {
  await standIns(page);
  await agent.can('send', 'queue', 'interrupt', 'decide');
  await agent.session();
  const f = await terminal(page);
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await agent.say(state('busy'));
  await expect(stateOf(page)).toHaveAttribute('data-state', 'working');
  // In another program, the window still showing.
  await setFocused(page, false);
  await agent.say(approval, waiting);
  const mark = head(page, RES.termA).getByTestId('term-attention');
  await expect(mark).toBeVisible();
  await expect.poll(() => page.title()).toBe('(1) Lem');
  // Back: the browser gives the keys to the frame that had them, and tells the page nothing.
  await setFocused(page, true);
  await expect(mark).toHaveCount(0);
  await expect.poll(() => page.title()).toBe('Lem');
});

test('a question answered elsewhere no longer counts, and a closed terminal takes its count with it', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await standIns(page);
  await agent.can('send', 'queue', 'interrupt', 'decide');
  await agent.session();
  await terminal(page);
  await agent.say(state('busy'));
  await expect(stateOf(page)).toHaveAttribute('data-state', 'working');
  await setHidden(page, true);
  await agent.say(approval, waiting);
  await expect.poll(() => page.title()).toBe('(1) Lem');
  // Allowed on another device: the session goes on.
  await agent.say({ ...approval, state: 'allowed' }, state('busy'));
  await expect.poll(() => page.title()).toBe('Lem');
  await agent.say({ ...approval, id: 'p2' }, waiting);
  await expect.poll(() => page.title()).toBe('(1) Lem');
  await setHidden(page, false);
  await head(page, RES.termA).getByRole('button', { name: /^More/ }).click();
  await page.getByRole('menuitem', { name: 'Close pane', exact: true }).click();
  await expect(tab(page, RES.termA)).toHaveCount(0);
  await expect.poll(() => page.title()).toBe('Lem');
});

test('a guest who may type is never called for what the agent asks the owner: no needs you, no mark, no notification', async ({ page }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
  await standIns(page);
  // As the engine has it: a page that is not the owner's is not told the session takes decisions.
  await agent.can('send', 'queue', 'interrupt');
  await agent.session();
  await openAsViewer(page, { typist: true });
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await notificationsOn(page);
  const t = head(page, RES.termA);
  await agent.say(state('busy'));
  await expect(t.getByTestId('term-state')).toHaveAttribute('data-state', 'working');
  await setHidden(page, true);
  await agent.say(approval, waiting);
  // Something after it that does show, so that the state before it has been taken.
  await agent.say(state('busy'), waiting);
  await page.waitForTimeout(1500);
  await expect(t.getByTestId('term-state')).toHaveAttribute('data-state', 'working');
  await expect(t.getByTestId('term-attention')).toHaveCount(0);
  expect(await notes(page), 'a guest was notified').toEqual([]);
  expect(await page.title()).toBe('Lem');
  await setHidden(page, false);
});
