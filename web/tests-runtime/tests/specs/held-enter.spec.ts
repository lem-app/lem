// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A control of the dashboard that opens a resource gives its frame the keys at once. The press that
// chose it is no press in the frame: an Enter still held presses nothing in the app's page and types
// nothing into a terminal, while what is typed next, even over the Enter, is the frame's.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, contentFrame, go, hostLog, menusSettled, open, openButton, paneHead, paneMenu, resourceFrame, signIn, tab, type Res } from '../lib/rt.ts';
import { STORY, agent, state, terminal } from '../lib/agent.ts';

async function hold(page: Page, ms: number) {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    await page.keyboard.down('Enter');
    await page.waitForTimeout(50);
  }
}
const toMachine = async (page: Page, r: Res) => {
  await go(page, `/machines/${r.machine}`);
  await openButton(page, r).focus();
};
const hasKeys = async (page: Page, r: Res) => (await resourceFrame(page, r)).evaluate(() => document.hasFocus());
const isOpen = (page: Page, r: Res) => expect(tab(page, r)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
const typedSince = async (t0: number, r: Res) =>
  (await hostLog('stdin'))
    .filter((l) => l.at >= t0 && l.terminal === r.id)
    .map((l) => String(l.data))
    .join('');

for (const already of [false, true]) {
  test(`an Enter held on Open presses nothing in an app ${already ? 'open already' : 'not open yet'}; one held in its page does`, async ({
    page,
    context,
  }) => {
    // The app's page has a button with the focus, which counts what reaches it.
    await context.addInitScript((up) => {
      const w = window as unknown as { __keys: number };
      w.__keys = 0;
      addEventListener('DOMContentLoaded', () => {
        if (document.getElementById('app') === null) return;
        const b = document.createElement('button');
        b.textContent = 'Delete';
        for (const type of ['keydown', 'click']) b.addEventListener(type, () => w.__keys++);
        document.body.append(b);
        // A page that loads under the held key takes the keys its frame has by then. One that is up
        // already waits to be given them, or the focus guard would take them back.
        if (up) addEventListener('focus', () => b.focus(), { once: true });
        else b.focus();
      });
    }, already);
    const keys = async () => (await contentFrame(page, RES.a1)).evaluate(() => (window as unknown as { __keys: number }).__keys);
    await signIn(page);
    if (already) {
      await open(page, RES.a1);
      await contentFrame(page, RES.a1);
    }
    await toMachine(page, RES.a1);
    await hold(page, 4000);
    await isOpen(page, RES.a1);
    expect(await hasKeys(page, RES.a1)).toBe(true);
    expect(await keys()).toBe(0);
    await page.keyboard.up('Enter');
    await (await contentFrame(page, RES.a1)).getByRole('button', { name: 'Delete' }).click();
    const before = await keys();
    await hold(page, 500);
    await page.keyboard.up('Enter');
    expect(await keys(), 'a key held in the page no longer repeats').toBeGreaterThan(before + 4);
  });
}

for (const r of [RES.a1, RES.termB])
  for (const ms of [30, 100, 250, 500])
    test(`${r.label} not open yet has the keys after an Enter of ${ms} ms`, async ({ page }) => {
      await signIn(page);
      await toMachine(page, r);
      const t0 = Date.now();
      await hold(page, ms);
      await page.keyboard.up('Enter');
      await isOpen(page, r);
      await expect.poll(() => hasKeys(page, r)).toBe(true);
      await expect(page.getByTestId(`cover-${r.id}`)).toHaveCount(0);
      expect(await typedSince(t0, r)).toBe('');
    });

test('an Enter held on Resume sends no line to the shell; what is typed over it, and after Space or a click, does', async ({ page }) => {
  await signIn(page);
  await open(page, RES.termA);
  await expect((await resourceFrame(page, RES.termA)).locator('.lem-test-rows')).toContainText('$');
  const t0 = Date.now();
  const typed = () => typedSince(t0, RES.termA);
  let want = '';
  const typesInto = async (c: string) => {
    await expect.poll(() => hasKeys(page, RES.termA), c).toBe(true);
    await page.keyboard.type(c);
    want += c;
    await expect.poll(typed).toBe(want);
  };
  await toMachine(page, RES.termA);
  await hold(page, 4000);
  await page.keyboard.up('Enter');
  await typesInto('a');
  // Letters that go down before the Enter is up.
  await toMachine(page, RES.termA);
  await page.keyboard.down('Enter');
  await page.waitForTimeout(60);
  await page.keyboard.down('l');
  await page.waitForTimeout(40);
  await page.keyboard.down('s');
  await page.keyboard.up('Enter');
  await page.keyboard.up('l');
  await page.keyboard.up('s');
  want += 'ls';
  await typesInto('b');
  await toMachine(page, RES.termA);
  await page.keyboard.press('Space');
  await typesInto('c');
  await toMachine(page, RES.termA);
  await openButton(page, RES.termA).click();
  await typesInto('d');
  // One that goes down in the terminal repeats there.
  for (let i = 0; i < 3; i++) await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await expect.poll(async () => (await typed()).length).toBe(want.length + 3);
});

test.describe('while a coding agent asks something in its terminal', () => {
  test.use({ viewport: { width: 1600, height: 900 } });
  test.beforeEach(() => agent.on());
  test.afterEach(() => agent.off());

  for (const how of ['Terminal', 'Show both'])
    test(`an Enter held on ${how} answers nothing there`, async ({ page }) => {
      await agent.session();
      await agent.say(...STORY);
      await terminal(page);
      const half = (name: string) =>
        paneHead(page, RES.termA).getByRole('group', { name: 'View' }).getByRole('button', { name, exact: true });
      await half('Agent').click();
      await expect(half('Agent')).toHaveAttribute('aria-pressed', 'true');
      await agent.say(state('waiting', { waiting_for: 'permission' }));
      await expect(paneHead(page, RES.termA).getByTestId('agent-state')).toHaveText('Needs you');
      const t0 = Date.now();
      if (how === 'Terminal') await half('Terminal').focus();
      else await (await paneMenu(page, RES.termA)).getByRole('menuitem', { name: how, exact: true }).focus();
      await hold(page, 1500);
      await page.keyboard.up('Enter');
      await expect(half('Terminal')).toHaveAttribute('aria-pressed', 'true');
      await expect(half('Agent')).toHaveAttribute('aria-pressed', String(how === 'Show both'));
      await expect(page.getByRole('menu')).toHaveCount(0);
      // One that went through would stand before what is typed after a press on the grid.
      await menusSettled(page);
      await (await resourceFrame(page, RES.termA)).locator('.xterm').click();
      await page.keyboard.type('k');
      await expect.poll(() => typedSince(t0, RES.termA)).toBe('k');
    });
});
