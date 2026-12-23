// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A file of the machine in the panel beside the conversation: from a path in the agent's words, from
// the list of what it edited; its two faces, its lines named in the message, its name's menu, and a
// phone's Back. Nothing of a file leaves the frame, and a guest is offered none.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, go, hostFile, hostLog, paneItem, resourceFrame, signIn } from '../lib/rt.ts';
import { openAsViewer } from '../lib/viewer.ts';
import { ICON } from '../lib/svg.ts';
import { SESSION, agent, edited, layoutButton, result, says, state, terminal, tool, user, view, type Event } from '../lib/agent.ts';

test.beforeEach(async () => {
  await agent.on();
  await agent.can('send', 'queue', 'interrupt', 'decide');
});
test.afterEach(() => agent.off());

const LINES = Array.from({ length: 200 }, (_, i) => `const line${i + 1} = ${i + 1};`);
const panel = (f: Frame) => f.locator('.lem-agent-panel');
/** What is shown: the list, or the one file. */
const title = (f: Frame) => panel(f).getByRole('heading').or(panel(f).getByRole('group', { name: 'Files' }).getByRole('button', { pressed: true }));
const body = (f: Frame) => panel(f).locator('.lem-agent-panel-body');
const source = (f: Frame) => panel(f).locator('.lem-viewer-text');
const field = (f: Frame) => f.locator('.lem-box-field');
const face = (f: Frame, name: string) => panel(f).getByRole('group', { name: 'Show' }).getByRole('button', { name, exact: true });
const faces = (f: Frame) => panel(f).getByRole('group', { name: 'Show' }).getByRole('button');
const path = (f: Frame, text: string) => f.locator('.lem-agent-list').getByRole('link', { name: text, exact: true });
const menu = (f: Frame) => panel(f).getByRole('menu');
const openRow = (f: Frame, name: string) => panel(f).getByRole('button', { name: `Open ${name}`, exact: true });
const back = (f: Frame) => panel(f).getByRole('button', { name: /^Back to / });
const editedList = (f: Frame) => panel(f).getByRole('button', { name: /^Edited in this/ });

async function opened(page: Page, words: string, ...events: Event[]): Promise<Frame> {
  await agent.session();
  await agent.say(user('u', 'Go'), ...events, says('a', words), state('idle'));
  const f = await terminal(page);
  await activateFrame(page, f);
  await layoutButton(f, 'Agent').click();
  await expect(view(f)).toBeVisible();
  return f;
}

/** The middle of a line of the source, from the window's top left. */
const placeOf = (f: Frame, n: number) => panel(f).locator('.lem-viewer-nums').evaluate((e, k) => {
  const r = e.getBoundingClientRect();
  const lines = e.textContent!.split('\n');
  const row = (r.height - 16) / lines.length;
  return { x: r.right + 40, y: r.top + 8 + (k - Number(lines[0]) + 0.5) * row };
}, n);
async function clickLine(f: Frame, n: number, how: 'click' | 'tap' = 'click') {
  const { x, y } = await placeOf(f, n);
  const box = (await panel(f).locator('.lem-viewer-nums').boundingBox())!;
  const top = await panel(f).locator('.lem-viewer-nums').evaluate((e) => e.getBoundingClientRect().top);
  const left = await panel(f).locator('.lem-viewer-nums').evaluate((e) => e.getBoundingClientRect().left);
  if (how === 'tap') await f.page().touchscreen.tap(box.x - left + x, box.y - top + y);
  else await f.page().mouse.click(box.x - left + x, box.y - top + y);
}
/** The lines a mark lies on. */
const under = (f: Frame, cls: string) => panel(f).evaluate((e, c) => {
  const nums = e.querySelector('.lem-viewer-nums')!;
  const mark = e.querySelector(c)?.getBoundingClientRect();
  if (mark === undefined) return null;
  const r = nums.getBoundingClientRect();
  const all = nums.textContent!.split('\n').map(Number);
  const row = (r.height - 16) / all.length;
  const line = (y: number) => Math.round(((y - r.top - 8) / row) * 100) / 100 + all[0]!;
  return [Math.round(line(mark.top)), Math.round(line(mark.bottom)) - 1];
}, cls);

test('a path in the agent’s words opens that file beside them at its line, and a folder or a command is no link', async ({ page }) => {
  await hostFile('src/long.ts', LINES.join('\n'));
  const f = await opened(page, 'The wait is at `src/long.ts:150`, see also ~/notes.md. Try `/clear`, `src/` or [the site](https://x.example/a/b.ts).');
  await expect(f.locator('.lem-agent-list .lem-md-path')).toHaveText(['src/long.ts:150', '~/notes.md']);
  const t0 = Date.now();
  await path(f, 'src/long.ts:150').click();
  await expect(title(f)).toHaveText('src/long.ts');
  await expect(source(f)).toContainText('const line150 = 150;');
  await expect.poll(() => under(f, '.lem-viewer-mark')).toEqual([150, 150]);
  await expect(panel(f).locator('.lem-viewer-mark')).toBeInViewport();
  await expect(body(f)).toBeFocused();
  await expect(faces(f)).toHaveCount(0);
  expect((await hostLog('read')).filter((l) => l.at >= t0).map((l) => l['path'])).toEqual([`${SESSION.cwd}/src/long.ts`]);
  // One that is not there says so, whatever was read before it.
  await path(f, '~/notes.md').click();
  await expect(title(f)).toHaveText('~/notes.md');
  await expect(body(f)).toHaveText('No such file');
  await page.keyboard.press('Escape');
  await expect(panel(f)).toBeHidden();
});

test('a name alone is a file the session touched before it is one of its folder', async ({ page }) => {
  await hostFile('deep/in/wait.ts', 'here\n');
  await hostFile('wait.ts', 'not here\n');
  const f = await opened(page, 'Now see `wait.ts:1`.', tool('r', 'Read', { file_path: `${SESSION.cwd}/deep/in/wait.ts` }), result('r', 'here'));
  await path(f, 'wait.ts:1').click();
  await expect(title(f)).toHaveText('deep/in/wait.ts');
  await expect(source(f)).toHaveText('here\n');
  // The file it read is one to press too.
  await panel(f).getByRole('button', { name: 'Close files' }).click();
  await f.locator('.lem-agent-step').getByRole('button', { name: 'deep/in/wait.ts', exact: true }).click();
  await expect(source(f)).toHaveText('here\n');
});

test('an edited file has its source and its changes, and what it was left on it comes back on', async ({ page }) => {
  await hostFile('src/long.ts', LINES.join('\n'));
  const f = await opened(page, 'Done.', ...edited('e1', 'src/long.ts', ['-old', '+const line1 = 1;']), ...edited('e2', 'b.ts', ['+b']));
  await f.getByRole('button', { name: 'Review' }).click();
  // Only on the file that is unfolded.
  await expect(panel(f).getByRole('button', { name: /^Open / })).toHaveCount(1);
  await openRow(f, 'src/long.ts').click();
  await expect(faces(f)).toHaveText(['Source', 'Changes']);
  await expect(face(f, 'Source')).toHaveAttribute('aria-pressed', 'true');
  await expect(source(f)).toContainText('const line200');
  await body(f).evaluate((e) => { e.scrollTop = 900; });
  await face(f, 'Changes').click();
  await expect(panel(f).getByRole('option')).toHaveCount(2);
  await expect(source(f)).toHaveCount(0);
  await face(f, 'Source').click();
  await expect(source(f)).toContainText('const line200');
  await expect.poll(() => body(f).evaluate((e) => e.scrollTop)).toBe(900);
  // Closed, and asked for again.
  await page.keyboard.press('Escape');
  await expect(panel(f)).toBeHidden();
  await expect(source(f)).toHaveCount(0);
  await paneItem(page, RES.termA, 'Files');
  await expect(title(f)).toHaveText('src/long.ts');
  await expect.poll(() => body(f).evaluate((e) => e.scrollTop)).toBe(900);
  await back(f).click();
  await expect(title(f)).toHaveText('Edited in this reply+2−1');
  await expect(panel(f).locator('.lem-agent-panel-file').first()).toBeFocused();
  // A file edited while it is read: its text and its place stay, and its lines are not where they
  // were until it is read again.
  await openRow(f, 'src/long.ts').click();
  await expect(panel(f).getByRole('listbox')).toHaveCount(1);
  await clickLine(f, 3);
  await expect(field(f)).toHaveValue('src/long.ts:3 ');
  await agent.say(...edited('e3', 'src/long.ts', ['+more']), says('a3', 'More.'));
  await expect(f.locator('.lem-agent-list')).toContainText('More.');
  await expect(panel(f).getByRole('listbox')).toHaveCount(0);
  await expect.poll(() => body(f).evaluate((e) => e.scrollTop)).toBe(0);
  await expect(source(f)).toContainText('const line200');
  await field(f).fill('');
  await clickLine(f, 4);
  await expect(field(f)).toHaveValue('');
  await back(f).click();
  await openRow(f, 'src/long.ts').click();
  await clickLine(f, 4);
  await expect(field(f)).toHaveValue('src/long.ts:4 ');
});

test('a document and a table open drawn, their source a press away; edited, the source is in the name’s menu', async ({ page }) => {
  await hostFile('docs/plan.md', '# The plan\n\nSee [it](https://plan.example/).\n');
  const f = await opened(page, 'In `docs/plan.md`, and the times in `./orders.csv`. All of it: `./data.json`.');
  await path(f, 'docs/plan.md').click();
  await expect(body(f).getByRole('heading', { name: 'The plan' })).toBeVisible();
  await expect(faces(f)).toHaveText(['Preview', 'Source']);
  await face(f, 'Source').click();
  await expect(source(f)).toContainText('# The plan');
  await expect(face(f, 'Source')).toBeFocused();
  await path(f, './orders.csv').click();
  await expect(body(f).getByRole('table')).toBeVisible();
  await expect(face(f, 'Preview')).toHaveAttribute('aria-pressed', 'true');
  await path(f, './data.json').click();
  await expect(face(f, 'Source')).toHaveAttribute('aria-pressed', 'true');

  await agent.say(...edited('e', 'docs/plan.md', ['-# Plan', '+# The plan']));
  await path(f, 'docs/plan.md').click();
  await expect(faces(f)).toHaveText(['Preview', 'Changes']);
  await title(f).getByRole('button').click();
  await menu(f).getByRole('menuitem', { name: 'Source' }).click();
  await expect(source(f)).toContainText('# The plan');
  await expect(panel(f).locator('[aria-pressed="true"]')).toHaveCount(0);
  await title(f).getByRole('button').click();
  await expect(menu(f).getByRole('menuitem')).toHaveText(['Add to message', 'Copy path', 'Download']);
});

test('a line of the source is named in the message, one more makes a range, and again takes it out', async ({ page }) => {
  await hostFile('src/long.ts', LINES.join('\n'));
  const f = await opened(page, 'At `src/long.ts:20`.');
  await path(f, 'src/long.ts:20').click();
  await expect(source(f)).toContainText('const line200');
  await clickLine(f, 22);
  await expect(field(f)).toHaveValue('src/long.ts:22 ');
  await expect(field(f)).toBeFocused();
  expect(await under(f, '.lem-agent-panel-marked')).toEqual([22, 22]);
  await clickLine(f, 25);
  await expect(field(f)).toHaveValue('src/long.ts:22-25 ');
  expect(await under(f, '.lem-agent-panel-marked')).toEqual([22, 25]);
  await clickLine(f, 24);
  await expect(field(f)).toHaveValue('');
  await expect(panel(f).locator('.lem-agent-panel-marked')).toHaveCount(0);

  // With the keys: Tab goes to a line in sight, and they stay in the panel.
  await body(f).evaluate((e) => { e.scrollTop = e.scrollHeight; });
  await body(f).focus();
  const line = panel(f).getByRole('option');
  await expect(line).toBeInViewport();
  await page.keyboard.press('Tab');
  await expect(line).toBeFocused();
  await page.keyboard.press('ArrowDown');
  const at = Number(/^\d+/.exec((await line.getAttribute('aria-label'))!)![0]);
  expect(at).toBeGreaterThan(100);
  await expect(line).toHaveAttribute('aria-label', `${at}: const line${at} = ${at};`);
  await page.keyboard.press('Enter');
  await expect(field(f)).toHaveValue(`src/long.ts:${at} `);
  await page.keyboard.press('Shift+ArrowDown');
  await expect(field(f)).toHaveValue(`src/long.ts:${at}-${at + 1} `);
  await expect(line).toHaveAttribute('aria-selected', 'true');
  await expect(line).toBeFocused();
});

test('far into a long file the line pressed is the line named', async ({ page }) => {
  await hostFile('src/huge.ts', Array.from({ length: 30000 }, (_, i) => `row ${i + 1}`).join('\n'));
  await signIn(page);
  // A size whose lines are no whole number of the browser's smallest unit of length.
  await page.evaluate(() => localStorage.setItem('lem.terminal.look.v1', JSON.stringify({ theme: 'lem-dark', agent: { theme: 'app', size: 15, mono: false } })));
  const f = await opened(page, 'At `src/huge.ts:29950`.');
  await path(f, 'src/huge.ts:29950').click();
  await expect(body(f)).toContainText('Showing lines 10,001 to 30,000 of 30,000');
  await expect.poll(() => under(f, '.lem-viewer-mark')).toEqual([29950, 29950]);
  await clickLine(f, 29952);
  await expect(field(f)).toHaveValue('src/huge.ts:29952 ');
});

test('the name is a menu: into the message, on the clipboard, saved; Esc closes it before the panel', async ({ page, browserName }) => {
  await page.context().addInitScript(() => {
    const set = DataTransfer.prototype.setData;
    DataTransfer.prototype.setData = function (this: DataTransfer, type: string, data: string) {
      (window as unknown as { __copied: string }).__copied = data;
      set.call(this, type, data);
    };
  });
  const f = await opened(page, 'In `src/app.ts`.');
  await path(f, 'src/app.ts').click();
  const name = title(f).getByRole('button');
  await expect(name).toHaveAttribute('aria-expanded', 'false');
  await name.press('Enter');
  await expect(menu(f).getByRole('menuitem')).toHaveText(['Add to message', 'Copy path', 'Download']);
  await expect(menu(f).getByRole('menuitem').first()).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(menu(f).getByRole('menuitem').last()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu(f)).toBeHidden();
  await expect(name).toBeFocused();
  await expect(panel(f)).toBeVisible();
  await name.click();
  await body(f).click({ position: { x: 200, y: 300 } });
  await expect(menu(f)).toBeHidden();

  await field(f).fill('');
  await name.click();
  await menu(f).getByRole('menuitem', { name: 'Add to message' }).click();
  await expect(field(f)).toHaveValue('src/app.ts ');
  await name.click();
  await menu(f).getByRole('menuitem', { name: 'Copy path' }).click();
  await expect(f.locator('.lem-note')).toHaveText('Path copied');
  await expect(f.locator('.lem-note')).toBeInViewport({ ratio: 1 });
  expect(await f.evaluate(() => (window as unknown as { __copied: string }).__copied)).toBe('/home/rt/dev/api/src/app.ts');
  if (browserName !== 'chromium') return;
  const saved = page.waitForEvent('download');
  await name.click();
  await menu(f).getByRole('menuitem', { name: 'Download' }).click();
  expect((await saved).suggestedFilename()).toBe('app.ts');
  await expect(panel(f).locator('.lem-agent-panel-percent')).toHaveText('');
});

test('a name that is not plain text enters no message and no clipboard, and what a file has is text', async ({ page }) => {
  await hostFile('a\u202eb.ts', '<img src=x onerror="window.__planted=1">\u202e\n');
  const f = await opened(page, 'Done.', ...edited('e', 'a\u202eb.ts', ['+x']));
  await f.getByRole('button', { name: 'Review' }).click();
  await openRow(f, 'a\ufffdb.ts').click();
  await expect(source(f)).toHaveText('<img src=x onerror="window.__planted=1">\ufffd\n');
  await expect(body(f).locator('img')).toHaveCount(0);
  await clickLine(f, 1);
  await expect(field(f)).toHaveValue('');
  await title(f).getByRole('button').click();
  await expect(menu(f).getByRole('menuitem')).toHaveText(['Download']);
  expect(await f.evaluate(() => (window as unknown as { __planted?: number }).__planted)).toBeUndefined();
});

test('a picture or a file that comes late is not drawn over what was opened since', async ({ page }) => {
  await hostFile('src/slow.ts', 'slow\n');
  await hostFile('icon.svg', ICON);
  const f = await opened(page, 'See `src/slow.ts`, `./icon.svg` and `src/app.ts`.');
  await f.evaluate(() => {
    const w = window as unknown as { __go: (() => void)[] };
    w.__go = [];
    const bytes = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = async function (this: Blob) {
      if (this.size === 5) await new Promise<void>((r) => { w.__go.push(r); });
      return bytes.call(this);
    };
    const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')!;
    Object.defineProperty(HTMLImageElement.prototype, 'src', { ...src, set(v: string) { w.__go.push(() => { src.set!.call(this, v); this.addEventListener('load', () => { document.body.dataset.loaded = '1'; }); }); } });
  });
  const held = () => f.evaluate(() => (window as unknown as { __go: unknown[] }).__go.length);
  const go = () => f.evaluate(() => { for (const g of (window as unknown as { __go: (() => void)[] }).__go.splice(0)) g(); });
  await path(f, 'src/slow.ts').click();
  await expect.poll(held).toBe(1);
  await path(f, './icon.svg').click();
  await expect.poll(held).toBe(2);
  await path(f, 'src/app.ts').click();
  await expect(source(f)).toContainText('export const line1 ');
  await go();
  await expect(f.locator('body')).toHaveAttribute('data-loaded', '1');
  await expect(title(f)).toHaveText('src/app.ts');
  await expect(source(f)).toContainText('export const line1 ');
  await expect(body(f).locator('img')).toHaveCount(0);
});

test('nothing of a file goes to the dashboard or stays in the browser', async ({ page }) => {
  await hostFile('src/secretive.ts', 'const hidden = "in the file";\n');
  await page.addInitScript(() => {
    const w = window as Window & { rtSaid?: string[] };
    w.rtSaid = [];
    window.addEventListener('message', (e) => w.rtSaid!.push(JSON.stringify(e.data)));
  });
  const f = await opened(page, 'At `src/secretive.ts:1`.');
  await path(f, 'src/secretive.ts:1').click();
  await expect(source(f)).toContainText('in the file');
  await clickLine(f, 1);
  await title(f).getByRole('button').click();
  await menu(f).getByRole('menuitem', { name: 'Copy path' }).click();
  await panel(f).getByRole('button', { name: 'Close files' }).click();
  const said = await page.evaluate(() => (window as Window & { rtSaid?: string[] }).rtSaid!.join('\n'));
  expect(said).not.toMatch(/secretive|in the file/);
  for (const where of [f, page.mainFrame()]) {
    const kept = await where.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage), history.state, location.href]));
    expect(kept).not.toMatch(/secretive|in the file/);
  }
});

test('a guest who may type has no file to open: paths are text, and nothing is read', async ({ page }) => {
  await agent.guest();
  await agent.session();
  await agent.say(user('u', 'Go'), tool('r', 'Read', { file_path: `${SESSION.cwd}/src/app.ts` }), result('r', 'x'), ...edited('e', 'src/app.ts', ['+x']), says('a', 'At `src/app.ts:3`.'), state('idle'));
  const t0 = Date.now();
  await openAsViewer(page, { typist: true });
  const f = await resourceFrame(page, RES.termA);
  await activateFrame(page, f);
  await layoutButton(f, 'Agent').click();
  await expect(f.locator('.lem-agent-list')).toContainText('At src/app.ts:3.');
  await expect(f.locator('.lem-md-path')).toHaveCount(0);
  await f.getByRole('button', { name: 'Review' }).click();
  await expect(panel(f).getByRole('option')).toHaveCount(1);
  await expect(panel(f).getByRole('button', { name: /^Open / })).toHaveCount(0);
  await panel(f).getByRole('button', { name: 'Close files' }).click();
  await f.getByRole('button', { name: /^Edited 1 file/ }).click();
  const steps = f.locator('.lem-agent-step');
  await expect(steps.getByRole('button', { name: 'src/app.ts', exact: true })).toHaveCount(1);
  await steps.getByRole('button', { name: 'src/app.ts', exact: true }).click();
  await expect(title(f)).toHaveText('src/app.ts');
  await expect(faces(f)).toHaveCount(0);
  await title(f).getByRole('button').click();
  await expect(menu(f).getByRole('menuitem')).toHaveText(['Add to message', 'Copy path']);
  expect((await hostLog('read')).filter((l) => l.at >= t0)).toEqual([]);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });

  test('Back retraces the steps and then leaves; one button names the other face', async ({ page }) => {
    await hostFile('src/long.ts', LINES.join('\n'));
    await agent.session();
    await agent.say(user('u', 'Go'), ...edited('e', 'src/long.ts', ['+const line1 = 1;']), says('a', 'At `src/long.ts:9`.'), state('idle'));
    const f = await terminal(page);
    await activateFrame(page, f, { tap: true });
    const address = page.url();
    // page.goBack() waits for the page itself to go somewhere.
    const goBack = () => page.evaluate(() => history.back());
    await f.getByRole('button', { name: 'Review' }).tap();
    await openRow(f, 'src/long.ts').tap();
    await expect(source(f)).toContainText('const line200');
    await expect(faces(f)).toHaveText(['Changes']);
    await face(f, 'Changes').tap();
    await expect(panel(f).getByRole('option')).toHaveCount(1);
    await expect(faces(f)).toHaveText(['Source']);
    await face(f, 'Source').tap();
    await clickLine(f, 3, 'tap');
    await expect(field(f)).toHaveValue('src/long.ts:3 ');
    await expect(field(f)).not.toBeFocused();
    expect(await f.evaluate(() => history.state)).toBe(2);

    await goBack();
    await expect(title(f)).toHaveText('Edited in this reply+1');
    await goBack();
    await expect(panel(f)).toBeHidden();
    expect(page.url()).toBe(address);
    // Closed by its own control, one Back is out of the session.
    await path(f, 'src/long.ts:9').tap();
    await expect(source(f)).toContainText('const line200');
    await back(f).tap();
    await editedList(f).tap();
    await openRow(f, 'src/long.ts').tap();
    await expect(source(f)).toContainText('const line200');
    await panel(f).getByRole('button', { name: 'Close files' }).tap();
    await expect(panel(f)).toBeHidden();
    await goBack();
    await expect.poll(() => page.url()).not.toBe(address);
  });

  /** So many files opened, as many times Back, and then in Settings, whose entry took the place of theirs. */
  async function inSettings(page: Page, files: number): Promise<{ f: Frame; address: string; wentBack: () => Promise<number> }> {
    await hostFile('src/p.ts', 'p\n');
    await agent.session();
    await agent.say(user('u', 'Go'), ...edited('e', 'src/p.ts', ['+p']), state('idle'));
    const f = await terminal(page);
    await activateFrame(page, f, { tap: true });
    await f.getByRole('button', { name: 'Review' }).tap();
    for (let i = 0; i < files; i++) {
      if (i > 0) await back(f).tap();
      await openRow(f, 'src/p.ts').tap();
      await expect(source(f)).toBeVisible();
    }
    for (let i = files; i > 0; i--) {
      await page.evaluate(() => history.back());
      await expect.poll(() => f.evaluate(() => history.state)).toBe(i);
    }
    await expect(title(f)).toHaveText('Edited in this reply+1');
    const address = page.url();
    await f.evaluate(() => {
      const w = window as Window & { rtBack?: number };
      w.rtBack = 0;
      const { go: went } = History.prototype;
      History.prototype.go = function (n) { w.rtBack!++; went.call(this, n); };
    });
    await go(page, '/settings');
    return { f, address, wentBack: () => f.evaluate(() => (window as Window & { rtBack?: number }).rtBack!) };
  }

  test('another session while the user is in Settings takes them nowhere', async ({ page }) => {
    const { f, wentBack } = await inSettings(page, 1);
    await expect(panel(f).locator('.lem-agent-panel-file')).toHaveCount(1);
    await agent.session({ ...SESSION, id: 'f3ffd625-0000-4000-8000-00000000000a' });
    await expect(panel(f).locator('.lem-agent-panel-file')).toHaveCount(0);
    expect(await wentBack()).toBe(0);
    expect(new URL(page.url()).pathname).toBe('/settings');
  });

  test('closed after a visit to Settings, the panel leaves the user in the session', async ({ page }) => {
    const { f, address, wentBack } = await inSettings(page, 2);
    await go(page, new URL(address).pathname);
    await activateFrame(page, f, { tap: true });
    await panel(f).getByRole('button', { name: 'Close files' }).tap();
    await expect(panel(f)).toBeHidden();
    expect(await wentBack()).toBe(0);
    expect(page.url()).toBe(address);
  });
});
