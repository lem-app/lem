// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A herdr in one terminal, with a session in each of its panes: which of them the list has in each
// mode, whose conversation a pane shows as the focus moves, and that no one but the machine is told.

import type { Frame, Page } from '@playwright/test';
import { agent, herdr, host, layoutButton, says, showBoth, state, user, view } from '../lib/agent.ts';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, cpSaw, cpWire, go, hostEveryPane, hostLog, hostSessions, menusSettled, needle, paneHead, resourceFrame, setHooks, signIn, tab, type HostSession } from '../lib/rt.ts';

const NAMES = ['login', 'export', 'linter'] as const;
type Name = (typeof NAMES)[number];

let key: Record<Name, string>;
let title: Record<Name, string>;
const words = (n: Name) => `Said in ${n}.`;
const each = <T>(fn: (n: Name) => T) => Object.fromEntries(NAMES.map((n) => [n, fn(n)])) as Record<Name, T>;
const folder = (n: Name) => `/home/rt/dev/${n}`;
const row = (n: Name): HostSession => ({ terminal: RES.termA.id, title: title[n], folder: folder(n), state: 'idle', since: 1_700_000_000_000 });

test.beforeEach(async () => {
  key = each(() => crypto.randomUUID().replaceAll('-', '').slice(0, 16));
  title = each((n) => `${n} ${needle()}`);
  await agent.on();
  await herdr.begin(NAMES.map((n) => ({ key: key[n], id: crypto.randomUUID(), cwd: folder(n), story: [user('u1', `Do ${n}`), says('a1', words(n)), state('idle')] })));
  await hostSessions(RES.termA, [row('login')]);
  await hostEveryPane(RES.termA, NAMES.map((n) => ({ ...row(n), session: key[n], terminals: [RES.termA.id] })));
});
test.afterEach(async () => {
  await agent.off();
  await hostSessions(RES.termA, 'refuse');
});

async function home(page: Page): Promise<number> {
  await signIn(page);
  await setHooks(page, ['agent-view']);
  const t0 = Date.now();
  await page.goto(D);
  return t0;
}

const onHome = (page: Page) => page.getByRole('main').getByRole('list', { name: 'Sessions' }).getByRole('button');
const inSidebar = (page: Page) => page.getByRole('complementary').getByRole('list', { name: 'Sessions' });
const rowOf = (page: Page, n: Name) => inSidebar(page).getByRole('button', { name: new RegExp(title[n]) });

async function shows(page: Page, n: Name, layout: 'agent' | 'terminal' | 'both' = 'agent') {
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('body')).toHaveAttribute('data-agent', layout, { timeout: 30_000 });
  if (layout !== 'terminal') await expect(view(f).getByText(words(n))).toBeVisible();
  for (const other of NAMES) if (other !== n) await expect(view(f).getByText(words(other))).toHaveCount(0);
  return f;
}

async function opened(page: Page, n: Name) {
  await onHome(page).filter({ hasText: title[n] }).click();
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  return shows(page, n);
}

const box = (f: Frame) => ({
  field: f.locator('.lem-box-field'),
  files: f.locator('.lem-box').getByRole('list', { name: 'Files' }).getByRole('listitem'),
  said: f.locator('.lem-box-row'),
});

async function write(f: Frame, text: string) {
  await box(f).field.click();
  await box(f).field.fill(text);
}

async function add(page: Page, f: Frame, name: string) {
  const chooser = page.waitForEvent('filechooser');
  await f.getByRole('button', { name: 'Attach' }).click();
  await (await chooser).setFiles([{ name, mimeType: 'text/plain', buffer: Buffer.from('one') }]);
  await expect(box(f).files.filter({ hasText: name })).toHaveCount(1);
}

async function boxEmpty(f: Frame) {
  await expect(box(f).field).toHaveValue('');
  await expect(box(f).files).toHaveCount(0);
  await expect(box(f).said).toHaveCount(0);
}

async function takesFiles() {
  for (const n of NAMES) await host('can', JSON.stringify(['send', 'queue', 'attach']), '', key[n]);
}

/** Sends what the session never answers. */
async function sendUnanswered(f: Frame, n: Name, text: string) {
  await herdr.outcome(key[n], null);
  const t0 = Date.now();
  await write(f, text);
  await box(f).field.press('Enter');
  await expect.poll(async () => (await agent.actions(t0)).length).toBe(1);
}

const lastRead = (of: string) => expect.poll(async () => (await readings(0)).at(-1)).toBe(of);

const lit = (page: Page) => inSidebar(page).locator('[aria-current]');
const readings = async (t0: number) => (await agent.opens(t0)).map((l) => l['session'] ?? 'focused');

test('every session has a row; one opened stays as the focus moves, and beside the terminal the focus is followed', async ({ page }) => {
  await home(page);
  await expect(onHome(page)).toHaveCount(3);
  const f = await opened(page, 'export');
  await expect(paneHead(page, RES.termA).getByTestId('term-title')).toContainText(title.export);
  await expect(lit(page)).toHaveCount(1);
  await expect(lit(page)).toContainText(title.export);

  await herdr.focus(key.linter);
  await herdr.say(key.export, says('a2', 'Still here.'));
  await expect(view(f).getByText('Still here.')).toBeVisible();
  await shows(page, 'export');

  await showBoth(f);
  await shows(page, 'linter', 'both');
  await expect(lit(page)).toContainText(title.linter);
  await herdr.focus(key.login);
  await shows(page, 'login', 'both');

  // Alone again, it is the one that was in sight.
  await layoutButton(f, 'Agent').click();
  await herdr.focus(key.linter);
  await expect.poll(() => readings(0).then((r) => r.at(-1))).toBe(key.login);
  await shows(page, 'login');

  await rowOf(page, 'linter').click();
  await shows(page, 'linter');
  await expect(lit(page)).toContainText(title.linter);
});

test('with the terminal alone in sight, the row pressed opens its session and the terminal keeps its focus', async ({ page }) => {
  await home(page);
  const f = await opened(page, 'login');
  await menusSettled(page);
  await layoutButton(f, 'Terminal').click();
  await shows(page, 'login', 'terminal');
  await herdr.focus(key.linter);
  await expect(lit(page)).toContainText(title.linter);
  await rowOf(page, 'export').click();
  await shows(page, 'export');
  await layoutButton(f, 'Terminal').click();
  await expect(lit(page)).toContainText(title.linter);
});

test('a reload keeps the session, and one that is gone by then leaves the page to the focus', async ({ page }) => {
  await home(page);
  await opened(page, 'export');
  await page.reload();
  await shows(page, 'export');
  await herdr.end(key.export);
  await page.reload();
  await shows(page, 'login');
});

test('a session that ends stays to be read, and no other takes its place', async ({ page }) => {
  await home(page);
  const f = await opened(page, 'export');
  await herdr.end(key.export);
  await expect(paneHead(page, RES.termA).getByTestId('agent-state')).toContainText('Ended');
  await herdr.focus(key.linter);
  await expect(view(f).getByText(words('export'))).toBeVisible();
  await rowOf(page, 'login').click();
  await shows(page, 'login');
});

test('what was not sent stays with its own session', async ({ page }) => {
  await home(page);
  const f = await opened(page, 'export');
  const field = f.locator('.lem-box-field');
  await write(f, 'for the export alone');
  await rowOf(page, 'linter').click();
  await shows(page, 'linter');
  await expect(field).toHaveValue('');
  await write(f, 'for the linter');
  await rowOf(page, 'export').click();
  await shows(page, 'export');
  await expect(field).toHaveValue('for the export alone');
  const t0 = Date.now();
  await field.press('Enter');
  await expect.poll(async () => (await agent.actions(t0)).map((a) => a['text'])).toEqual(['for the export alone']);
});

test('a message with no answer as its session is left may not have been sent, and says so there', async ({ page }) => {
  await home(page);
  const f = await opened(page, 'export');
  await herdr.outcome(key.export, null);
  const t0 = Date.now();
  const field = f.locator('.lem-box-field');
  await write(f, 'did this get there');
  await field.press('Enter');
  await expect.poll(async () => (await agent.actions(t0)).length).toBe(1);
  await rowOf(page, 'linter').click();
  await shows(page, 'linter');
  const said = f.locator('.lem-box-row');
  await expect(said).toHaveCount(0);
  await expect(field).toHaveValue('');
  await rowOf(page, 'export').click();
  await shows(page, 'export');
  await expect(said).toContainText(['did this get thereMay not have been sent']);
  await expect(field).toHaveValue('');
  expect(await agent.actions(t0)).toHaveLength(1);
});

test('what is written and added before a session has begun is that one’s, also when another is opened first', async ({ page }) => {
  await takesFiles();
  await home(page);
  const f = await opened(page, 'export');
  await herdr.hold(key.linter, true);
  await rowOf(page, 'linter').click();
  await lastRead(key.linter);
  await write(f, 'for the linter');
  await add(page, f, 'notes.txt');
  await rowOf(page, 'login').click();
  await shows(page, 'login');
  await boxEmpty(f);
  await herdr.hold(key.linter, false);
  await rowOf(page, 'linter').click();
  await shows(page, 'linter');
  await expect(box(f).field).toHaveValue('for the linter');
  await expect(box(f).files).toContainText(['notes.txt']);
});

test('a file dropped on the session shown goes to its folder, also before it has begun', async ({ page }) => {
  await takesFiles();
  await home(page);
  const f = await opened(page, 'export');
  await herdr.hold(key.linter, true);
  await rowOf(page, 'linter').click();
  await lastRead(key.linter);
  const t0 = Date.now();
  await f.locator('.lem-agent-scroll').evaluate((at) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['one'], 'notes.txt', { type: 'text/plain' }));
    at.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
  });
  await expect(box(f).files).toContainText(['notes.txt']);
  await expect.poll(async () => (await hostLog('file')).filter((l) => l.at >= t0).map((l) => l['session'])).toEqual([key.linter]);
  await herdr.hold(key.linter, false);
  await shows(page, 'linter');
  await expect(box(f).files).toContainText(['notes.txt']);
  await write(f, 'look');
  await box(f).field.press('Enter');
  await expect.poll(async () => (await agent.actions(t0)).map((a) => a['files'])).toEqual([['/home/rt/dev/linter/notes.txt']]);
});

test('files chosen after another session was opened are not added to that one', async ({ page }) => {
  await takesFiles();
  await home(page);
  const f = await opened(page, 'export');
  const chooser = page.waitForEvent('filechooser');
  await f.getByRole('button', { name: 'Attach' }).click();
  const chosen = await chooser;
  await rowOf(page, 'linter').click();
  await shows(page, 'linter');
  await chosen.setFiles([{ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('one') }]);
  await expect(f.locator('.lem-box-pickfile')).toHaveCount(0);
  await boxEmpty(f);
});

const NOT_BEGUN: Record<string, { open: (page: Page) => Promise<void>; then: (page: Page, f: Frame) => Promise<void> }> = {
  'it ends as it is opened': {
    open: async (page) => {
      await herdr.hold(key.linter, true);
      await rowOf(page, 'linter').click();
      await lastRead(key.linter);
    },
    then: async () => {
      await herdr.end(key.linter);
      await host('break', undefined, '&code=not_found', key.linter);
    },
  },
  'it was over before': {
    open: async (page) => {
      await herdr.end(key.linter);
      await herdr.hold(key.login, true);
      await rowOf(page, 'linter').click();
      await lastRead('focused');
    },
    then: () => herdr.hold(key.login, false),
  },
  'Terminal is pressed first, then Agent': {
    open: async (page) => {
      await herdr.hold(key.linter, true);
      await rowOf(page, 'linter').click();
      await lastRead(key.linter);
    },
    then: async (page, f) => {
      await menusSettled(page);
      await layoutButton(f, 'Terminal').click();
      await expect(f.locator('body')).toHaveAttribute('data-agent', 'terminal');
      await layoutButton(f, 'Agent').click();
    },
  },
};
for (const [how, { open, then }] of Object.entries(NOT_BEGUN))
  test(`what is written for a session that does not begin is neither shown nor sent in the focused one: ${how}`, async ({ page }) => {
    await takesFiles();
    await home(page);
    const f = await opened(page, 'export');
    await open(page);
    await write(f, 'for the linter');
    await add(page, f, 'notes.txt');
    const t0 = Date.now();
    await then(page, f);
    await shows(page, 'login');
    await boxEmpty(f);
    await box(f).field.press('Enter');
    await write(f, 'for the login');
    await box(f).field.press('Enter');
    await expect.poll(async () => (await agent.actions(t0)).map((a) => [a['text'], a['files']])).toEqual([['for the login', undefined]]);
  });

test('beside the terminal, what was not sent stays with its session as the focus moves', async ({ page }) => {
  await takesFiles();
  await page.setViewportSize({ width: 1500, height: 900 });
  await home(page);
  const f = await opened(page, 'login');
  await menusSettled(page);
  await showBoth(f);
  await sendUnanswered(f, 'login', 'did this get there');
  await write(f, 'for the login');
  await add(page, f, 'notes.txt');
  await herdr.focus(key.linter);
  await shows(page, 'linter', 'both');
  await boxEmpty(f);
  await herdr.focus(key.login);
  await shows(page, 'login', 'both');
  await expect(box(f).field).toHaveValue('for the login');
  await expect(box(f).files).toContainText(['notes.txt']);
  await expect(box(f).said).toContainText(['did this get thereMay not have been sent']);
});

test('a session left again before it began keeps what waited for it, and what came since', async ({ page }) => {
  await takesFiles();
  await home(page);
  const f = await opened(page, 'linter');
  await sendUnanswered(f, 'linter', 'did this get there');
  await write(f, 'one');
  await add(page, f, 'one.txt');
  await rowOf(page, 'login').click();
  await shows(page, 'login');
  await boxEmpty(f);
  await herdr.hold(key.linter, true);
  await rowOf(page, 'linter').click();
  await lastRead(key.linter);
  await write(f, 'two');
  await add(page, f, 'two.txt');
  await rowOf(page, 'login').click();
  await shows(page, 'login');
  await boxEmpty(f);
  await herdr.hold(key.linter, false);
  await rowOf(page, 'linter').click();
  await shows(page, 'linter');
  await expect(box(f).field).toHaveValue(/one/);
  await expect(box(f).field).toHaveValue(/two/);
  await expect(box(f).files).toContainText(['one.txt', 'two.txt']);
  await expect(box(f).said).toContainText(['did this get thereMay not have been sent']);
});

test('the terminal opened to answer one session stays when another has the focus in it', async ({ page }) => {
  await home(page);
  const f = await opened(page, 'export');
  await herdr.focus(key.linter);
  await herdr.say(key.export, state('waiting', { waiting_for: 'permission' }));
  await f.getByRole('button', { name: 'Open terminal' }).click();
  await expect(lit(page)).toContainText(title.linter);
  await expect(f.locator('body')).toHaveAttribute('data-agent', 'terminal');
});

test('Focused pane: one row, whose conversation follows the focus, chosen while a session is open', async ({ page }) => {
  await home(page);
  await opened(page, 'export');
  await go(page, '/settings/appearance');
  const t0 = Date.now();
  await page.getByRole('combobox', { name: 'herdr sessions' }).selectOption('Focused pane');
  await go(page, '/');
  await expect(onHome(page)).toHaveCount(1);
  await expect(onHome(page)).toContainText(title.login);
  await onHome(page).click();
  await shows(page, 'login');
  await herdr.focus(key.linter);
  await shows(page, 'linter');
  expect(new Set(await readings(t0))).toEqual(new Set(['focused']));
  await page.reload();
  await shows(page, 'linter');
});

test('an engine that does not know the choice is asked as before it, and shown as before it', async ({ page }) => {
  await hostSessions(RES.termA, 'refuse');
  await hostSessions(RES.termA, [row('login')]);
  await home(page);
  await expect(onHome(page)).toHaveCount(1);
  await expect(onHome(page)).toContainText(title.login);
});

// Planted: each of these in an address, a request, a stored layout or a message to the control plane.
test('the control plane is never told a session, its key or the choice', async ({ page }) => {
  const t0 = await home(page);
  await opened(page, 'export');
  await rowOf(page, 'linter').click();
  await shows(page, 'linter');
  const t1 = Date.now();
  await go(page, '/settings/appearance');
  await page.getByRole('combobox', { name: 'herdr sessions' }).selectOption('Focused pane');
  await page.getByRole('combobox', { name: 'herdr sessions' }).selectOption('Every pane');
  await go(page, '/workspaces');
  await shows(page, 'login');
  await rowOf(page, 'linter').click();
  await shows(page, 'linter');
  await page.reload();
  await shows(page, 'linter');
  // What a layout is saved with comes some seconds after the change.
  await page.waitForTimeout(6_000); // wait-ok: that nothing is told has no event to wait for
  expect(await cpSaw(t0, [...Object.values(key), ...Object.values(title).map((t) => t.split(' ')[1] ?? '')])).toEqual([]);
  // A saved layout has a list of its own by the name `panes`.
  const told = (await cpWire(t1)).map((w) => `${w.kind} ${w.text.replaceAll('"panes":[', '[')}`);
  expect(told.filter((w) => /panes|focused|herdr/i.test(w))).toEqual([]);
  expect((await hostLog('agent')).some((l) => l['session'] === key.linter), 'the spec opened no session by its key').toBe(true);
  expect(page.url()).not.toContain(key.linter);
});
