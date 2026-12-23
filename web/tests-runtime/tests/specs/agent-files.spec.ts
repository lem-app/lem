// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// All files, in the panel beside the conversation: the session's folder as a tree, what the agent
// changed told in it, a file opened from it and Back to it. A guest is offered none.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { HOST_API, RES, activateFrame, holdList, hostFile, hostLog, paneItem, resourceFrame, splitOpen } from '../lib/rt.ts';
import { SESSION, agent, edited, layoutButton, says, state, terminal, user, view, type Event } from '../lib/agent.ts';

test.beforeEach(async () => {
  await agent.on();
  await agent.can('send', 'queue', 'interrupt', 'decide');
});
test.afterEach(() => agent.off());

const panel = (f: Frame) => f.locator('.lem-agent-panel');
const body = (f: Frame) => panel(f).locator('.lem-agent-panel-body');
const lists = (f: Frame) => panel(f).getByRole('group', { name: 'Files' }).getByRole('button');
const tree = (f: Frame) => panel(f).getByRole('tree', { name: 'All files' });
const rows = (f: Frame) => tree(f).getByRole('treeitem');
const names = (f: Frame) => rows(f).locator('bdi');
const node = (f: Frame, name: string) => rows(f).filter({ has: f.locator('bdi').getByText(name, { exact: true }) });
const source = (f: Frame) => panel(f).locator('.lem-viewer-text');
const back = (f: Frame) => panel(f).getByRole('button', { name: 'Back to All files' });
const top = (f: Frame) => body(f).evaluate((e) => e.scrollTop);

/** A folder of the machine for one test, with those files and none an earlier run of it gave. */
async function folder(name: string, ...files: string[]): Promise<string> {
  expect((await fetch(`${HOST_API}/folder?name=${encodeURIComponent(name)}`, { method: 'DELETE' })).status).toBe(204);
  for (const path of files) await hostFile(`${name}/${path}`, `// ${path}\n`);
  return `${SESSION.cwd}/${name}`;
}

async function opened(page: Page, cwd: string, ...events: Event[]): Promise<Frame> {
  await agent.session({ ...SESSION, cwd });
  await agent.say(user('u', 'Go'), ...events, state('idle'));
  const f = await terminal(page);
  await activateFrame(page, f);
  await layoutButton(f, 'Agent').click();
  await expect(view(f)).toBeVisible();
  return f;
}

test('the session’s folder is a tree: its folders open in place, what was edited is told in it, and it is as it was left', async ({ page }) => {
  const cwd = await folder('shop', 'src/app.ts', 'src/lib/a.ts', 'src/lib/b.ts', 'f10.txt', 'f2.txt', '.env');
  const f = await opened(page, cwd, ...edited('e1', 'shop/src/lib/a.ts', ['-x', '+y', '+z']), ...edited('e2', 'shop/src/app.ts', ['+w']), says('a', 'Done.'));
  await paneItem(page, RES.termA, 'Files');
  await expect(lists(f)).toHaveText(['Edited in this session+3−1', 'All files']);
  await lists(f).last().click();
  await expect(lists(f)).toHaveText(['Edited in this session', 'All files']);
  await expect(rows(f)).toHaveText(['src+3−1', 'f2.txt', 'f10.txt']);
  await expect(panel(f).locator('.lem-agent-panel-tools')).toHaveText('~/dev/api/shopHidden files');

  await node(f, 'src').click();
  await expect(rows(f)).toHaveText(['src', 'lib+2−1', 'app.ts+1', 'f2.txt', 'f10.txt']);
  await expect(node(f, 'lib')).toHaveAttribute('aria-level', '2');
  await node(f, 'lib').click();
  await expect(rows(f)).toHaveText(['src', 'lib', 'a.ts+2−1', 'b.ts', 'app.ts+1', 'f2.txt', 'f10.txt']);
  await panel(f).getByRole('button', { name: 'Hidden files' }).click();
  await expect(names(f).nth(5)).toHaveText('.env');
  await panel(f).getByRole('button', { name: 'Hidden files' }).click();
  await expect(names(f)).toHaveCount(7);

  await node(f, 'b.ts').click();
  await expect(source(f)).toHaveText('// src/lib/b.ts\n');
  await back(f).click();
  await expect(node(f, 'b.ts')).toHaveAttribute('aria-current', 'true');
  await expect(node(f, 'b.ts')).toBeFocused();

  // Edited while it is shown: only the numbers change.
  await agent.say(...edited('e3', 'shop/src/lib/b.ts', ['+n']));
  await expect(node(f, 'b.ts')).toHaveText('b.ts+1');
  await expect(node(f, 'b.ts')).toBeFocused();

  // A new file is there when the tree is shown again, with the folders that were open.
  await page.keyboard.press('Escape');
  await expect(panel(f)).toBeHidden();
  await hostFile('shop/src/new.ts', '');
  await paneItem(page, RES.termA, 'Files');
  await expect(names(f)).toHaveText(['src', 'lib', 'a.ts', 'b.ts', 'app.ts', 'new.ts', 'f2.txt', 'f10.txt']);
  await node(f, 'src').click();
  await expect(rows(f)).toHaveText(['src+4−1', 'f2.txt', 'f10.txt']);
});

test('Back from a file named in the conversation is at that file in the tree, its folders open', async ({ page }) => {
  const cwd = await folder('named', 'a/one.ts', 'b/deep/two.ts', ...Array.from({ length: 60 }, (_, i) => `a/n${i}.ts`));
  const f = await opened(page, cwd, says('a', 'See `b/deep/two.ts`, and `/home/rt/dev/api/src/app.ts:3`.'));
  await f.locator('.lem-agent-list').getByRole('link', { name: 'b/deep/two.ts' }).click();
  await expect(source(f)).toContainText('two.ts');
  await back(f).click();
  await expect(names(f)).toHaveText(['a', 'b', 'deep', 'two.ts']);
  await expect(node(f, 'two.ts')).toBeFocused();
  await expect(node(f, 'two.ts')).toHaveAttribute('aria-current', 'true');
  await node(f, 'a').click();
  await expect(names(f)).toHaveCount(65);
  await f.locator('.lem-agent-list').getByRole('link', { name: 'b/deep/two.ts' }).click();
  await expect(source(f)).toContainText('two.ts');
  await back(f).click();
  await expect(node(f, 'two.ts')).toBeInViewport();
  // One that is not in the folder is not in its tree.
  await f.locator('.lem-agent-list').getByRole('link', { name: '/home/rt/dev/api/src/app.ts:3' }).click();
  await expect(source(f)).toContainText('line3');
  await back(f).click();
  await expect(names(f)).toHaveCount(65);
  await expect(tree(f).locator('[aria-current]')).toHaveCount(0);
});

test('the keys go about in the tree', async ({ page }) => {
  const cwd = await folder('keys', 'a/one.ts', 'b/two.ts', 'z.ts');
  const f = await opened(page, cwd, says('a', 'Hello.'));
  await paneItem(page, RES.termA, 'Files');
  await expect(names(f)).toHaveText(['a', 'b', 'z.ts']);
  await expect(body(f)).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(node(f, 'a')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(names(f)).toHaveText(['a', 'one.ts', 'b', 'z.ts']);
  await page.keyboard.press('ArrowRight');
  await expect(node(f, 'one.ts')).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(node(f, 'a')).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(names(f)).toHaveText(['a', 'b', 'z.ts']);
  await page.keyboard.press('End');
  await expect(node(f, 'z.ts')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(node(f, 'z.ts')).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(node(f, 'b')).toBeFocused();
  await page.keyboard.press('Home');
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await expect(source(f)).toHaveText('// z.ts\n');
});

test('what is read in the tree stays in sight when it is listed again', async ({ page }) => {
  const cwd = await folder('still', ...Array.from({ length: 80 }, (_, i) => `n${i}.ts`));
  const f = await opened(page, cwd, says('a', 'Hello.'));
  await paneItem(page, RES.termA, 'Files');
  await expect(names(f)).toHaveCount(80);
  await body(f).evaluate((e) => { e.scrollTop = 900; });
  const at = () => node(f, 'n40.ts').evaluate((e) => Math.round(e.getBoundingClientRect().top));
  const was = await at();
  await expect.poll(() => top(f)).toBe(900);
  await panel(f).getByRole('button', { name: 'Edited in this session' }).click();
  await hostFile('still/m1.ts', '');
  await hostFile('still/m2.ts', '');
  await lists(f).last().click();
  await expect(names(f)).toHaveCount(82);
  expect(await at()).toBe(was);
  expect(await top(f)).toBeGreaterThan(900);
});

test('a name is text, and what cannot be opened or shown says so', async ({ page }) => {
  await folder('plain', "<img src=x onerror='window.__planted=1'>.ts", 'a\u2060b.ts');
  const f = await opened(page, `${SESSION.cwd}/plain`, says('a', 'Hello.'));
  await paneItem(page, RES.termA, 'Files');
  await expect(names(f)).toHaveText(["<img src=x onerror='window.__planted=1'>.ts", 'a\ufffdb.ts']);
  await expect(tree(f).locator('img')).toHaveCount(0);

  await agent.session({ ...SESSION, id: 'f3ffd625-0000-4000-8000-000000000001', cwd: '/home/rt' });
  await agent.say(user('v', 'Hello'), state('idle'));
  await expect(names(f)).toHaveText(['dev', 'planted', 'notes.md']);
  await node(f, 'planted').click();
  // The one with a line break in it is no name.
  await expect(names(f)).toHaveText(['dev', 'planted', '-rf', '$(touch pwned)', "x'; touch pwned; '", 'notes.md']);
  await expect(tree(f)).toContainText('1 name cannot be shown');

  await agent.session({ ...SESSION, id: 'f3ffd625-0000-4000-8000-000000000002', cwd: '/' });
  await agent.say(user('w', 'Hello'), state('idle'));
  await node(f, 'root').click();
  await expect(tree(f)).toContainText('No permission to read this folder');
  await node(f, 'etc').click();
  await expect(tree(f)).toContainText('No such folder');

  await agent.session({ ...SESSION, id: 'f3ffd625-0000-4000-8000-000000000003' });
  await agent.say(user('x', 'Hello'), state('idle'));
  await expect(node(f, 'out')).toHaveText('outlink');
  await expect(node(f, 'out')).toHaveAttribute('aria-disabled', 'true');
  const t0 = Date.now();
  await node(f, 'out').click({ force: true });
  await node(f, 'sock').click({ force: true });
  await expect(tree(f)).toContainText('2 names cannot be shown');
  await node(f, 'many').click();
  await expect(tree(f)).toContainText('Showing the first 2,000: use the terminal for the rest');
  expect((await hostLog('list')).filter((l) => l.at >= t0).map((l) => l['path'])).toEqual([`${SESSION.cwd}/many`]);
  expect((await hostLog('read')).filter((l) => l.at >= t0)).toEqual([]);
  expect(await f.evaluate(() => (window as { __planted?: number }).__planted)).toBeUndefined();
});

test('the tree holds so many names: past it the folder opened first folds', async ({ page }) => {
  const f = await opened(page, '/home/rt/many', says('a', 'Hello.'));
  await paneItem(page, RES.termA, 'Files');
  // By their paths: Playwright takes seconds to tell the roles of so many rows in WebKit.
  const at = (name: string) => f.locator(`[data-path="/home/rt/many/${name}"]`);
  const all = f.locator('.lem-agent-panel-node[data-path]');
  await expect(all).toHaveCount(7);
  for (let i = 0; i < 5; i++) {
    await at(`m${i}`).focus();
    await page.keyboard.press('ArrowRight');
    await expect(all).toHaveCount(7 + 2000 * Math.min(i + 1, 4));
  }
  await expect(at('m0')).toHaveAttribute('aria-expanded', 'false');
  await expect(at('m4')).toHaveAttribute('aria-expanded', 'true');
});

test('a listing that comes late takes the keys from no other terminal', async ({ page }) => {
  await page.setViewportSize({ width: 1700, height: 900 });
  const cwd = await folder('late', 'a.ts', 'b.ts');
  const f = await opened(page, cwd, says('a', 'See `b.ts:1`.'));
  await splitOpen(page, RES.termA, RES.termB);
  const other = await resourceFrame(page, RES.termB);
  await activateFrame(page, f);
  await f.locator('.lem-agent-list').getByRole('link', { name: 'b.ts:1', exact: true }).click();
  await expect(source(f)).toBeVisible();
  await holdList(cwd, true);
  await back(f).click();
  await activateFrame(page, other);
  await expect.poll(() => other.evaluate(() => document.hasFocus())).toBe(true);
  await holdList(cwd, false);
  await expect(node(f, 'b.ts')).toHaveAttribute('aria-current', 'true');
  expect(await other.evaluate(() => document.hasFocus())).toBe(true);
});

test('a guest is offered no files, and nothing is listed', async ({ page }) => {
  await agent.guest();
  const t0 = Date.now();
  const f = await opened(page, SESSION.cwd, says('a', 'Hello.'));
  await paneItem(page, RES.termA, 'Files');
  await expect(panel(f).getByRole('heading')).toHaveText('Edited in this session');
  await expect(body(f)).toHaveText('Nothing edited yet');
  await expect(lists(f)).toHaveCount(0);
  await expect(tree(f)).toHaveCount(0);
  expect((await hostLog('list')).filter((l) => l.at >= t0)).toEqual([]);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true });
  test('Back goes from the file to the tree and out of it; the lists are no steps', async ({ page }) => {
    const cwd = await folder('phone', 'a/one.ts', 'z.ts');
    await agent.session({ ...SESSION, cwd });
    await agent.say(user('u', 'Go'), says('a', 'Hello.'), state('idle'));
    const f = await terminal(page);
    await activateFrame(page, f, { tap: true });
    await paneItem(page, RES.termA, 'Files');
    await node(f, 'a').tap();
    await lists(f).first().tap();
    await expect(body(f)).toHaveText('Nothing edited yet');
    await lists(f).last().tap();
    expect((await node(f, 'one.ts').boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await node(f, 'one.ts').tap();
    await expect(source(f)).toHaveText('// a/one.ts\n');
    const goBack = () => page.evaluate(() => history.back());
    await goBack();
    await expect(node(f, 'one.ts')).toHaveAttribute('aria-current', 'true');
    await goBack();
    await expect(panel(f)).toBeHidden();
  });
});
