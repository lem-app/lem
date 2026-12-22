// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// New session: from its dialog to the session in the Agent view. What is typed in the terminal is
// one fixed line, whatever the folder and the message are, and only at a shell's prompt.

import type { Page } from '@playwright/test';
import { SESSION, agent, host, sent, view } from '../lib/agent.ts';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, activateFrame, cpSaw, hostLog, hostPrint, hostSessions, menusSettled, needle, resourceFrame, setHooks, signIn } from '../lib/rt.ts';
import { FRESH, box, press, setup } from '../lib/setup.ts';
import { links, made, sessionDialog, shell, strip, told, typed } from '../lib/shell.ts';

const FOLDER = '/home/rt/$(touch x) && `id` | -rf "it\'s';
const TRUST = '\r\n Do you trust the files in this folder?\r\n\r\n > 1. Yes, proceed\r\n   2. No, exit\r\n';

test.beforeEach(async () => {
  await agent.on();
  await shell({ prompt: true, says: { claude: TRUST, 'claude --resume': '\r\n Resume session\r\n > Fix the login\r\n' } });
  await hostSessions(RES.termA, [{ terminal: RES.termA.id, title: 'Fix $(id); rm -rf', folder: FOLDER, state: 'idle', since: Date.now() - 60_000 }]);
});
test.afterEach(async () => {
  await agent.off();
  await setup(null);
  await shell({});
  await hostSessions(RES.termA, 'refuse');
});

async function dialog(page: Page): Promise<ReturnType<typeof sessionDialog>> {
  await signIn(page);
  await setHooks(page, ['agent-view']);
  await page.goto(D);
  await expect(page.getByRole('region', { name: 'Sessions' })).toContainText('Fix');
  await page.getByRole('complementary').getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('menuitem', { name: 'New session' }).click();
  await menusSettled(page);
  return sessionDialog(page);
}

test('a session starts in the folder of the last one, and its first message is there', async ({ page }) => {
  const d = await dialog(page);
  await expect(d.getByLabel('Folder', { exact: true })).toHaveValue(FOLDER);
  const secret = needle();
  const message = `Fix it; $(touch y) \`id\` ${secret}`;
  const t0 = Date.now();
  await d.getByLabel('Message').fill(message);
  await d.getByLabel('Message').press('Enter');
  const { args, res, f } = await made(page, t0);
  await expect(d).toHaveCount(0);
  expect(args).toEqual({ label: expect.stringMatching(/^claude( \d+)?$/), cols: 80, rows: 24, cwd: FOLDER });

  // Claude asks first whether to trust the folder: the terminal shows it, and the message waits.
  await expect(f.locator('.lem-test-rows')).toContainText('Do you trust the files in this folder?');
  await expect(strip(f)).toContainText('Waiting for Claude');
  await expect(strip(f)).toContainText(message);
  expect(await typed(res)).toBe('claude\r');
  expect(await told(res)).toEqual([]);
  await page.keyboard.press('Enter');
  await expect.poll(() => typed(res)).toBe('claude\r\r');

  await links(res, { ...SESSION, cwd: FOLDER });
  await expect(f.locator('body')).toHaveAttribute('data-agent', 'agent');
  await expect.poll(async () => (await told(res)).map((a) => [a['do'], a['text']])).toEqual([['queue', message]]);
  await host('say', JSON.stringify(sent('u1', message)), '', res.id);
  await expect(view(f).getByText(message)).toBeVisible();
  await expect(strip(f)).toBeHidden();
  expect(await typed(res)).toBe('claude\r\r');
  expect(await cpSaw(t0, [secret])).toEqual([]);
});

test('Resume starts Claude’s own list of sessions, and the one chosen shows in the Agent view', async ({ page }) => {
  const d = await dialog(page);
  const t0 = Date.now();
  await d.getByRole('button', { name: 'Resume' }).click();
  const { args, res, f } = await made(page, t0);
  expect(args['cwd']).toBe(FOLDER);
  await expect(f.locator('.lem-test-rows')).toContainText('Resume session');
  await expect(strip(f)).toBeHidden();
  expect(await typed(res)).toBe('claude --resume\r');
  await links(res, SESSION);
  await host('say', JSON.stringify(sent('u1', 'Fix the login')), '', res.id);
  await expect(f.locator('body')).toHaveAttribute('data-agent', 'agent');
  expect(await told(res)).toEqual([]);
});

test('with no prompt it types nothing until the user presses Start Claude', async ({ page }) => {
  await shell({ prompt: false, says: { claude: TRUST } });
  const d = await dialog(page);
  const t0 = Date.now();
  await d.getByLabel('Message').fill('hello');
  await d.getByRole('button', { name: 'Send' }).click();
  const { res, f } = await made(page, t0);
  await expect(strip(f)).toContainText('Starting Claude');
  await expect(strip(f)).toContainText('Claude was not started', { timeout: 20_000 });
  expect(await typed(res)).toBe('');
  await strip(f).getByRole('button', { name: 'Start Claude' }).click();
  await expect(strip(f)).toContainText('Waiting for Claude');
  await expect.poll(() => typed(res)).toBe('claude\r');
});

test('once the user has typed, a prompt starts nothing after their words', async ({ page }) => {
  await shell({ prompt: false });
  const d = await dialog(page);
  const t0 = Date.now();
  await d.getByLabel('Message').fill('hello');
  await d.getByRole('button', { name: 'Send' }).click();
  const { res, f } = await made(page, t0);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await activateFrame(page, f);
  await page.keyboard.type('rm ');
  await expect.poll(() => typed(res)).toBe('rm ');
  await expect(strip(f)).toContainText('Claude was not started');
  await expect(strip(f).getByRole('button', { name: 'Start Claude' })).toBeHidden();
  await hostPrint(res, '\x1b[?2004h$ at a prompt');
  await expect(f.locator('.lem-test-rows')).toContainText('at a prompt');
  expect(await typed(res)).toBe('rm ');
});

test('a frame loaded again types nothing more, and still has the message', async ({ page }) => {
  // Deaf, it answers no ping, and the dashboard loads it again.
  await page.addInitScript(() => addEventListener('message', (e) => {
    if (document.documentElement.dataset['deaf'] !== undefined) e.stopImmediatePropagation();
  }));
  const d = await dialog(page);
  const t0 = Date.now();
  await d.getByLabel('Message').fill('hello');
  await d.getByRole('button', { name: 'Send' }).click();
  const first = await made(page, t0);
  await expect.poll(() => typed(first.res)).toBe('claude\r');
  await first.f.evaluate(() => { document.documentElement.dataset['deaf'] = ''; });
  await expect.poll(async () => (await hostLog('syn')).filter((l) => l['type'] === 'terminal' && l['resource'] === first.res.id).length, { timeout: 60_000 }).toBe(2);
  const f = await resourceFrame(page, first.res);
  await expect(strip(f)).toContainText('Waiting for Claude');
  await links(first.res, SESSION);
  await expect.poll(async () => (await told(first.res)).map((a) => [a['do'], a['text']])).toEqual([['queue', 'hello']]);
  expect(await typed(first.res)).toBe('claude\r');
});

test('without the plugin its question comes first, and Claude starts after it', async ({ page }) => {
  await setup({ ...FRESH, state: [{ state: 'not_installed' }, { state: 'not_installed' }, { state: 'not_installed' }, { state: 'installed' }] });
  const d = await dialog(page);
  const t0 = Date.now();
  await d.getByLabel('Message').fill('hello');
  await d.getByRole('button', { name: 'Send' }).click();
  const { res, f } = await made(page, t0);
  await expect(box(f)).toBeVisible();
  expect(await typed(res)).toBe('');
  await press(f, 'Cancel').click();
  await expect.poll(() => typed(res)).toBe('claude\r');
});

test('where Claude Code is not found the shell says so, and the message can be copied', async ({ page }) => {
  await setup({ state: { state: 'no_claude' } });
  await shell({ prompt: true, says: { claude: '\r\nclaude: command not found\r\n\x1b[?2004h$ ' } });
  const d = await dialog(page);
  const t0 = Date.now();
  await d.getByLabel('Message').fill('hello');
  await d.getByRole('button', { name: 'Send' }).click();
  const { res, f } = await made(page, t0);
  await expect(f.locator('.lem-test-rows')).toContainText('claude: command not found');
  await expect(strip(f)).toContainText('Claude Code was not found');
  expect(await typed(res)).toBe('claude\r');
  await strip(f).getByRole('button', { name: 'Dismiss' }).click();
  await expect(strip(f)).toBeHidden();
});
