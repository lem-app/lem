// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// New session: from its dialog to the session in the Agent view. What is typed in the terminal is
// one fixed line, whatever the folder and the message are, and only at a shell's prompt.

import type { Frame, Page } from '@playwright/test';
import { SESSION, agent, host, sent, view } from '../lib/agent.ts';
import { expect, test } from '../lib/fixtures.ts';
import { D, HOST_API, RES, activateFrame, cpSaw, hostLog, hostPrint, hostSessions, needle, paneItem, resourceFrame, setHooks, signIn } from '../lib/rt.ts';
import { FRESH, box, press, setup } from '../lib/setup.ts';
import { links, made, sessionDialog, shell, strip, told, typed } from '../lib/shell.ts';

const FOLDER = '/home/rt/$(touch${IFS}x)&&`id`|-rf"it\'s';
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
  await page.getByRole('complementary').getByRole('button', { name: 'New session' }).click();
  return sessionDialog(page);
}

// Deaf, a frame answers no ping, and the dashboard loads it again.
const deafens = (page: Page) => page.addInitScript(() => addEventListener('message', (e) => {
  if (document.documentElement.dataset['deaf'] !== undefined) e.stopImmediatePropagation();
}));

async function send(page: Page, text = 'hello'): ReturnType<typeof made> {
  await deafens(page);
  const d = await dialog(page);
  const t0 = Date.now();
  await d.getByLabel('Message').fill(text);
  await d.getByRole('button', { name: 'Send' }).click();
  return made(page, t0);
}

async function loadedAgain(page: Page, { res, f }: Awaited<ReturnType<typeof made>>): Promise<Frame> {
  await f.evaluate(() => { document.documentElement.dataset['deaf'] = ''; });
  await expect.poll(async () => (await hostLog('syn')).filter((l) => l['type'] === 'terminal' && l['resource'] === res.id).length, { timeout: 60_000 }).toBe(2);
  return resourceFrame(page, res);
}

/** Holds back what types, until the call it returns. */
async function heldBack(page: Page): Promise<() => void> {
  let release = () => {};
  const held = new Promise<void>((done) => { release = done; });
  await page.context().route(/\/agent-start\.js/, async (route) => {
    await held;
    await route.continue();
  });
  return release;
}

// The page has the keys before the terminal's field does: a key pressed in between is lost.
async function atTerminal(page: Page, f: Frame): Promise<void> {
  await activateFrame(page, f);
  await expect(f.locator('.xterm-helper-textarea')).toBeFocused();
}

const startClaude = (f: Frame) => strip(f).getByRole('button', { name: 'Start Claude' });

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
  expect(args).toEqual({ label: expect.stringMatching(/^shell \d+$/), cols: 80, rows: 24, cwd: FOLDER });

  // Claude asks first whether to trust the folder: the terminal shows it, and the message waits.
  await expect(f.locator('.lem-test-rows')).toContainText('Do you trust the files in this folder?');
  await expect(strip(f)).toContainText('Waiting for Claude');
  await expect(strip(f)).toContainText(message);
  expect(await typed(res)).toBe('claude\r');
  expect(await told(res)).toEqual([]);
  await atTerminal(page, f);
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

const sessionsWith = (agents: string[]) =>
  hostSessions(RES.termA, { raw: `${JSON.stringify({ sessions: [{ terminal: RES.termA.id, title: 'Fix it', folder: FOLDER, state: 'idle', since: Date.now() - 60_000 }], more: false, agents })}\n` });

// As after a restart: which agents there are is said over a terminal, and none has said it yet.
async function sendUnsaid(page: Page, how: 'Send' | 'Resume' = 'Send'): ReturnType<typeof made> {
  await deafens(page);
  await hostSessions(RES.termA, { raw: '' });
  await signIn(page);
  await setHooks(page, ['agent-view']);
  await page.goto(D);
  await page.getByRole('region', { name: 'Sessions' }).getByRole('button', { name: 'New session' }).click();
  const d = sessionDialog(page);
  await expect(d.getByLabel('Agent').locator('option')).toHaveText(['Claude Code', 'OpenCode']);
  await expect(d.getByLabel('Agent')).toHaveValue('claude-code');
  const t0 = Date.now();
  if (how === 'Send') await d.getByRole('textbox', { name: 'Message' }).fill('hello');
  await d.getByRole('button', { name: how }).click();
  const m = await made(page, t0);
  await expect(m.f.locator('.lem-test-rows')).toContainText('$');
  return m;
}

test('a machine that has not said which agents it has: the message waits, and the one it has is started once it says', async ({ page }) => {
  const { res, f } = await sendUnsaid(page);
  await expect(strip(f)).toContainText('Starting…');
  await expect(strip(f)).toContainText('hello');
  expect(await typed(res)).toBe('');
  await sessionsWith(['opencode']);
  await expect(strip(f)).toContainText('Waiting for OpenCode');
  await expect.poll(() => typed(res)).toBe('opencode\r');
});

test('what the user types before the machine has said is not run', async ({ page }) => {
  const { res, f } = await sendUnsaid(page);
  await atTerminal(page, f);
  await page.keyboard.type('rm -rf ');
  await expect.poll(() => typed(res)).toBe('rm -rf ');
  await sessionsWith(['opencode']);
  await expect(strip(f)).toContainText(/OpenCode/i);
  expect(await typed(res)).toBe('rm -rf ');
  await expect(strip(f)).toContainText('OpenCode was not started');
});

test('nor when the frame is loaded again before it has', async ({ page }) => {
  const first = await sendUnsaid(page);
  await atTerminal(page, first.f);
  await page.keyboard.type('rm -rf ');
  await expect.poll(() => typed(first.res)).toBe('rm -rf ');
  const f = await loadedAgain(page, first);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await sessionsWith(['opencode']);
  await expect(strip(f)).toContainText(/OpenCode/i);
  expect(await typed(first.res)).toBe('rm -rf ');
  await expect(strip(f)).toContainText('Type opencode to start');
});

test('an answer that comes after another agent was named corrects what to type, and types nothing', async ({ page }) => {
  await shell({ prompt: false });
  const { res, f } = await sendUnsaid(page);
  await expect(startClaude(f)).toBeVisible({ timeout: 45_000 });
  await sessionsWith(['opencode']);
  await expect(strip(f)).toContainText('Type opencode to start');
  await expect(startClaude(f)).toBeHidden();
  await expect(strip(f).getByRole('button', { name: 'Start OpenCode' })).toBeHidden();
  await hostPrint(res, '\x1b[?2004h');
  await expect(strip(f)).toContainText('Type opencode to start');
  expect(await typed(res)).toBe('');
});

test('and in a frame loaded again too', async ({ page }) => {
  const first = await sendUnsaid(page);
  await atTerminal(page, first.f);
  await page.keyboard.type('rm -rf ');
  await expect.poll(() => typed(first.res)).toBe('rm -rf ');
  const f = await loadedAgain(page, first);
  await expect(strip(f)).toContainText('Type claude to start', { timeout: 30_000 });
  await sessionsWith(['opencode']);
  await expect(strip(f)).toContainText('Type opencode to start');
  expect(await typed(first.res)).toBe('rm -rf ');
});

test('an answer that comes after the user started Claude changes nothing', async ({ page }) => {
  await shell({ prompt: false, says: { claude: TRUST } });
  const { res, f } = await sendUnsaid(page);
  await startClaude(f).click({ timeout: 45_000 });
  await expect(strip(f)).toContainText('Waiting for Claude');
  await sessionsWith(['opencode']);
  await expect(page.getByRole('complementary')).toContainText('Fix it');
  await expect(strip(f)).toContainText('Waiting for Claude');
  await expect.poll(() => typed(res)).toBe('claude\r');
});

// The two cross on their way, so the frame has to know too: told here past the dashboard's own check.
test('nor does one that crosses the frame\'s word that it has typed', async ({ page }) => {
  const { res, f } = await sendUnsaid(page);
  await expect(strip(f)).toContainText('Waiting for Claude', { timeout: 45_000 });
  await expect.poll(() => typed(res)).toBe('claude\r');
  await f.evaluate(() => addEventListener('message', (e) => {
    if (e.data.t === 'agent_start') requestAnimationFrame(() => requestAnimationFrame(() => { document.documentElement.dataset['taken'] = ''; }));
  }));
  await (await f.frameElement()).evaluate((el) => {
    const { contentWindow, src } = el as HTMLIFrameElement;
    contentWindow!.postMessage({ v: 1, t: 'agent_start', do: 'start', agent: 'opencode', again: true, text: 'hello' }, new URL(src).origin);
  });
  await expect(f.locator('html')).toHaveAttribute('data-taken', '');
  await expect(strip(f)).toContainText('Waiting for Claude');
  expect(await typed(res)).toBe('claude\r');
});

test('nor what is typed in another tab', async ({ page, context }) => {
  const stored: string[] = [];
  page.on('response', (r) => {
    if (r.url().endsWith('/v1/workspace') && r.request().method() === 'PUT' && r.ok()) stored.push(r.request().postData() ?? '');
  });
  const { res, f } = await sendUnsaid(page);
  await expect.poll(() => stored.some((w) => w.includes(res.id)), 'the workspace is stored, for another tab to open').toBe(true);
  const two = await context.newPage();
  await two.goto(page.url());
  await expect.poll(async () => (await hostLog('syn')).filter((l) => l['type'] === 'terminal' && l['resource'] === res.id).length).toBe(2);
  const other = await resourceFrame(two, res);
  await expect(other.locator('.lem-test-rows')).toContainText('$');
  await atTerminal(two, other);
  await two.keyboard.type('rm -rf ');
  await expect.poll(() => typed(res)).toBe('rm -rf ');
  await expect(f.locator('.lem-test-rows')).toContainText('rm -rf');
  await sessionsWith(['opencode']);
  await expect(strip(f)).toContainText('OpenCode was not started', { timeout: 30_000 });
  await expect(strip(f).getByRole('button', { name: 'Start OpenCode' })).toBeHidden();
  expect(await typed(res)).toBe('rm -rf ');
});

test('Resume says that it is starting before the machine has said', async ({ page }) => {
  const { res, f } = await sendUnsaid(page, 'Resume');
  await expect(strip(f)).toContainText('Starting…');
  await sessionsWith(['opencode']);
  await expect.poll(() => typed(res)).toBe('opencode -c\r');
  await expect(strip(f)).toBeHidden();
});

test('a message dismissed before the machine has said starts nothing', async ({ page }) => {
  const { res, f } = await sendUnsaid(page);
  await strip(f).getByRole('button', { name: 'Dismiss' }).click();
  await expect(strip(f)).toBeHidden();
  await sessionsWith(['opencode']);
  await expect(page.getByRole('complementary').getByText('Fix it')).toBeVisible();
  await expect(strip(f)).toBeHidden();
  expect(await typed(res)).toBe('');
});

test('of several agents the one picked starts, has the first message, and is picked the next time', async ({ page }) => {
  await sessionsWith(['claude-code', 'opencode', 'pi']);
  const d = await dialog(page);
  const agents = d.getByLabel('Agent');
  await expect(agents.locator('option')).toHaveText(['Claude Code', 'OpenCode']);
  await expect(agents).toHaveValue('claude-code');
  await agents.selectOption('opencode');
  const t0 = Date.now();
  await d.getByRole('textbox', { name: 'Message' }).fill('hello');
  await d.getByRole('button', { name: 'Send' }).click();
  const { args, res, f } = await made(page, t0);
  expect(args).toEqual({ label: expect.stringMatching(/^shell \d+$/), cols: 80, rows: 24, cwd: FOLDER });
  await expect(strip(f)).toContainText('Waiting for OpenCode');
  await expect.poll(() => typed(res)).toBe('opencode\r');
  await host('can', '["send"]', '', res.id);
  await host('session', JSON.stringify({ ...SESSION, agent: 'opencode', id: 'home' }), '', res.id);
  await host('say', '{"kind":"state","status":"idle"}', '', res.id);
  await expect.poll(async () => (await told(res)).map((a) => [a['do'], a['text']])).toEqual([['send', 'hello']]);
  await expect(strip(f)).toBeHidden();
  expect(await typed(res)).toBe('opencode\r');
  await page.goto(D);
  await page.getByRole('region', { name: 'Sessions' }).getByRole('button', { name: 'New session' }).click();
  await expect(d.getByLabel('Agent')).toHaveValue('opencode');
});

test('with one agent there is nothing to pick', async ({ page }) => {
  await sessionsWith(['opencode', 'pi']);
  const d = await dialog(page);
  await expect(d.getByPlaceholder('Message OpenCode')).toBeVisible();
  await expect(d.getByLabel('Agent')).toHaveCount(0);
  const t0 = Date.now();
  await d.getByRole('button', { name: 'Resume' }).click();
  const { res } = await made(page, t0);
  await expect.poll(() => typed(res)).toBe('opencode -c\r');
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 320, height: 640 } });
  test('the agent has a row of its own, and the title and the pickers keep theirs', async ({ page }) => {
    await sessionsWith(['claude-code', 'opencode']);
    await signIn(page);
    await setHooks(page, ['agent-view']);
    await page.goto(D);
    await page.getByRole('region', { name: 'Sessions' }).getByRole('button', { name: 'New session' }).click();
    const d = sessionDialog(page);
    const place = async (part: ReturnType<typeof d.getByLabel>) => {
      const b = (await part.boundingBox())!;
      expect(b.x + b.width).toBeLessThanOrEqual(320);
      return { top: b.y, bottom: b.y + b.height, middle: b.y + b.height / 2 };
    };
    const agent = await place(d.getByLabel('Agent'));
    const title = await place(d.getByRole('heading', { name: 'New session' }));
    const message = await place(d.getByRole('textbox', { name: 'Message' }));
    expect(title.bottom - title.top).toBeLessThan(32);
    expect(title.bottom).toBeLessThan(agent.top);
    expect(agent.bottom).toBeLessThanOrEqual(message.top);
    const row = (await place(d.getByLabel('Machine'))).middle;
    for (const part of [d.getByLabel('Folder', { exact: true }), d.getByRole('button', { name: 'Send' })])
      expect(Math.abs((await place(part)).middle - row)).toBeLessThanOrEqual(2);
  });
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
  // Pressed from the keyboard, so that the button has the focus.
  await startClaude(f).press('Enter');
  await expect(strip(f)).toContainText('Waiting for Claude');
  await expect.poll(() => typed(res)).toBe('claude\r');
  await page.keyboard.type('1');
  await expect.poll(() => typed(res)).toBe('claude\r1');
});

test('once the user has typed, a prompt starts nothing after their words', async ({ page }) => {
  await shell({ prompt: false });
  const d = await dialog(page);
  const t0 = Date.now();
  await d.getByLabel('Message').fill('hello');
  await d.getByRole('button', { name: 'Send' }).click();
  const { res, f } = await made(page, t0);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await atTerminal(page, f);
  await page.keyboard.type('rm ');
  await expect.poll(() => typed(res)).toBe('rm ');
  await expect(strip(f)).toContainText('Claude was not started');
  await expect(strip(f).getByRole('button', { name: 'Start Claude' })).toBeHidden();
  await hostPrint(res, '\x1b[?2004h$ at a prompt');
  await expect(f.locator('.lem-test-rows')).toContainText('at a prompt');
  expect(await typed(res)).toBe('rm ');
});

// Planted: what types is still on its way when the user types at the prompt.
test('nor after words typed before zsh, slow to draw its prompt, shows them again', async ({ page }) => {
  await shell({ prompt: false });
  const { res, f } = await send(page);
  const rows = f.locator('.lem-test-rows');
  await expect(rows).toContainText('$');
  await expect(strip(f)).toContainText('Starting Claude');
  const opened = (await hostLog('syn')).filter((l) => l['type'] === 'terminal' && l['resource'] === res.id);
  const resized = (await hostLog('resize')).filter((l) => l['terminal'] === res.id);
  const cols = Number([...opened, ...resized].at(-1)!['cols']);
  await hostPrint(res, '\r\x1b[Krm -rf ');
  await expect(rows).toContainText('rm -rf');
  await hostPrint(res, `\x1b[7m%\x1b[27m${' '.repeat(cols - 1)}\r \r`);
  await expect(rows).toContainText('rm -rf %');
  await hostPrint(res, '\r\x1b[J~ % \x1b[K\x1b[?1h\x1b=\x1b[?2004hr\x08rm -rf ');
  await expect(rows).toContainText('~ % rm -rf');
  await expect(strip(f)).toContainText('Claude was not started');
  await expect(startClaude(f)).toBeHidden();
  expect(await typed(res)).toBe('');
});

test('what the user typed before the page could start Claude is not run', async ({ page }) => {
  const release = await heldBack(page);
  const { res, f } = await send(page);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await atTerminal(page, f);
  await page.keyboard.type('rm -rf ');
  await expect.poll(() => typed(res)).toBe('rm -rf ');
  release();
  await expect(strip(f)).toContainText('Claude was not started');
  await expect(startClaude(f)).toBeHidden();
  expect(await typed(res)).toBe('rm -rf ');
});

test('what the terminal answers a program is not the user typing', async ({ page }) => {
  const release = await heldBack(page);
  const { res, f } = await send(page);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await hostPrint(res, '\x1b[c');
  await expect.poll(() => typed(res)).toContain('\x1b[?');
  const answer = await typed(res);
  release();
  await expect.poll(() => typed(res)).toBe(`${answer}claude\r`);
});

test('nothing is typed into a program that has the whole screen', async ({ page }) => {
  await shell({ prompt: false });
  const { res, f } = await send(page);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await hostPrint(res, '\x1b[?1049h\x1b[?2004hin an editor');
  await expect(strip(f)).toContainText('Claude was not started', { timeout: 20_000 });
  await expect(startClaude(f)).toBeHidden();
  await hostPrint(res, '\x1b[?1049l');
  await expect(startClaude(f)).toBeVisible();
  expect(await typed(res)).toBe('');
});

// The paste mode comes first and the whole screen last, with more between than xterm reads in one go.
test('nothing is typed while the screen is being drawn', async ({ page }) => {
  const snapshot = async (q: string) => expect((await fetch(`${HOST_API}/snapshot?do=${q}`)).status).toBe(200);
  await snapshot('on');
  try {
    const { res, f } = await send(page);
    await expect(f.locator('.lem-test-rows')).toContainText('live after the snapshot');
    await expect(strip(f)).toContainText('Starting Claude');
    await snapshot('fresh&paste=1&lines=60000&alt=1');
    await expect(f.locator('.lem-test-rows')).toContainText('live after fresh', { timeout: 30_000 });
    await expect(strip(f)).toContainText('Claude was not started', { timeout: 20_000 });
    expect(await typed(res)).toBe('');
  } finally {
    await snapshot('off');
  }
});

/** The terminal's field has the keys, and its shell is not at a prompt yet. */
async function atField(page: Page): ReturnType<typeof send> {
  await shell({ prompt: false });
  const m = await send(page);
  await expect(m.f.locator('.lem-test-rows')).toContainText('$');
  await activateFrame(page, m.f);
  await m.f.locator('.xterm').click();
  await expect.poll(() => m.f.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea'))).toBe(true);
  await expect(strip(m.f)).toContainText('Starting Claude');
  return m;
}

async function promptComes({ res, f }: Awaited<ReturnType<typeof made>>): Promise<void> {
  await hostPrint(res, '\x1b[?2004hat a prompt');
  await expect(f.locator('.lem-test-rows')).toContainText('at a prompt');
  await expect(strip(f)).toContainText('Claude was not started');
}

test('an input method open as the prompt comes: nothing is typed before its words', async ({ page }) => {
  const m = await atField(page);
  const says = (type: string) =>
    m.f.evaluate((t) => document.activeElement?.dispatchEvent(new CompositionEvent(t, { data: '', bubbles: true, composed: true })), type);
  await says('compositionstart');
  await promptComes(m);
  await expect(startClaude(m.f)).toBeHidden();
  expect(await typed(m.res)).toBe('');
  await says('compositionend');
  await expect(startClaude(m.f)).toBeVisible();
});

test('the words of an input method are all that is typed', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'compositions are driven through the DevTools protocol');
  const m = await atField(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: 'ka', selectionStart: 2, selectionEnd: 2 });
  await promptComes(m);
  await cdp.send('Input.insertText', { text: 'KA' });
  await expect.poll(() => typed(m.res)).toBe('KA');
  await expect(startClaude(m.f)).toBeHidden();
});

test('the words of an input method sent as the field loses the keys are the user typing', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'compositions are driven through the DevTools protocol');
  const m = await atField(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: 'rm -rf ', selectionStart: 7, selectionEnd: 7 });
  await m.f.evaluate(() => (document.activeElement as HTMLElement).blur());
  await expect.poll(() => typed(m.res)).toBe('rm -rf ');
  await promptComes(m);
  await expect(startClaude(m.f)).toBeHidden();
  expect(await typed(m.res)).toBe('rm -rf ');
});

test('a composition begun as another is given up is an open one', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'compositions are driven through the DevTools protocol');
  const m = await atField(page);
  const cdp = await page.context().newCDPSession(page);
  const set = (text: string) => cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
  await set('ka');
  await Promise.all([set(''), set('ki')]);
  await promptComes(m);
  await expect(startClaude(m.f)).toBeHidden();
  expect(await typed(m.res)).toBe('');
});

test.describe('dictation on an iPhone', () => {
  test.skip(({ browserName }) => browserName !== 'webkit', 'iOS has only WebKit, and what is replayed is its editor');
  test.beforeEach(({ context }) =>
    context.addInitScript(() => Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' })));

  // As WebKit makes them (dictation.spec.ts): words written over ones before are held.
  const dictates = (f: Frame, then: 'blur' | 'nothing') =>
    f.evaluate((then) => {
      const ta = document.activeElement as HTMLTextAreaElement;
      document.execCommand('insertText', false, 'x');
      ta.setSelectionRange(ta.selectionStart - 1, ta.selectionStart);
      document.execCommand('insertText', false, 'rm -rf ');
      if (then === 'blur') ta.blur();
    }, then);

  test('words sent as the keyboard is closed are the user typing', async ({ page }) => {
    const m = await atField(page);
    await dictates(m.f, 'blur');
    await expect.poll(() => typed(m.res)).toBe('rm -rf ');
    await promptComes(m);
    await expect(startClaude(m.f)).toBeHidden();
    expect(await typed(m.res)).toBe('rm -rf ');
  });

  test('words held as the prompt comes: nothing is typed before them', async ({ page }) => {
    const m = await atField(page);
    await dictates(m.f, 'nothing');
    await promptComes(m);
    await expect(startClaude(m.f)).toBeHidden();
    expect(await typed(m.res)).toBe('');
    await m.f.evaluate(() => (document.activeElement as HTMLElement).blur());
    await expect.poll(() => typed(m.res)).toBe('rm -rf ');
    await expect(startClaude(m.f)).toBeHidden();
  });
});

test('one line is typed, however often a prompt comes', async ({ page }) => {
  const { res, f } = await send(page);
  await expect.poll(() => typed(res)).toBe('claude\r');
  for (let i = 0; i < 5; i++) await hostPrint(res, '\x1b[?2004l\r\n\x1b[?1049h\x1b[?1049l\x1b[?2004h$ ');
  await hostPrint(res, 'the last');
  await expect(f.locator('.lem-test-rows')).toContainText('the last');
  await atTerminal(page, f);
  await page.keyboard.type('1');
  await expect.poll(() => typed(res)).toBe('claude\r1');
});

test('a frame that makes no certificate is loaded again by itself, starts Claude once, and has the keys as the first would', async ({ page }) => {
  await page.addInitScript(() => {
    if (location.pathname !== '/__bb/term' || sessionStorage.getItem('loaded') !== null) return;
    sessionStorage.setItem('loaded', '');
    RTCPeerConnection.generateCertificate = () => new Promise(() => {});
  });
  const { res, f } = await send(page);
  await expect.poll(() => typed(res), { timeout: 20_000 }).toBe('claude\r');
  await expect(f.locator('.xterm-helper-textarea')).toBeFocused();
  await page.keyboard.type('1');
  await expect.poll(() => typed(res)).toBe('claude\r1');
  await links(res, SESSION);
  await expect.poll(async () => (await told(res)).map((a) => [a['do'], a['text']])).toEqual([['queue', 'hello']]);
});

test('a frame loaded again types and sends nothing more, and has the message for the user to send', async ({ page }) => {
  const first = await send(page);
  await expect.poll(() => typed(first.res)).toBe('claude\r');
  const f = await loadedAgain(page, first);
  await expect(strip(f)).toContainText('Waiting for Claude');
  await links(first.res, SESSION);
  await expect(view(f).getByRole('textbox')).toHaveValue('hello');
  await expect(strip(f)).toBeHidden();
  expect(await told(first.res)).toEqual([]);
  await activateFrame(page, f);
  await view(f).getByRole('textbox').press('Enter');
  await expect.poll(async () => (await told(first.res)).map((a) => [a['do'], a['text']])).toEqual([['queue', 'hello']]);
  expect(await typed(first.res)).toBe('claude\r');
});

test('a frame loaded again before anything was typed says what to type', async ({ page }) => {
  await shell({ prompt: false });
  const first = await send(page, 'left\u202eright');
  await expect(strip(first.f)).toContainText('left right');
  await shell({ prompt: true, says: { claude: TRUST } });
  const f = await loadedAgain(page, first);
  await hostPrint(first.res, '\x1b[?2004h$ at a prompt');
  await expect(f.locator('.lem-test-rows')).toContainText('at a prompt');
  await expect(strip(f)).toContainText('Type claude to start');
  await expect(startClaude(f)).toBeHidden();
  expect(await typed(first.res)).toBe('');
});

// The frame before was gone before the page could tell that the user had typed.
test('a frame loaded again after words nobody told of does not offer to start Claude behind them', async ({ page }) => {
  await shell({ prompt: false });
  const release = await heldBack(page);
  const first = await send(page);
  await expect(first.f.locator('.lem-test-rows')).toContainText('$');
  await atTerminal(page, first.f);
  await page.keyboard.type('rm -rf ');
  await expect.poll(() => typed(first.res)).toBe('rm -rf ');
  const f = await loadedAgain(page, first);
  release();
  await hostPrint(first.res, '\x1b[?2004h');
  await expect(strip(f)).toBeVisible();
  await expect(startClaude(f)).toBeHidden();
  expect(await typed(first.res)).toBe('rm -rf ');
});

test('a message dismissed does not come back with a frame loaded again', async ({ page }) => {
  const first = await send(page);
  await expect.poll(() => typed(first.res)).toBe('claude\r');
  await strip(first.f).getByRole('button', { name: 'Dismiss' }).click();
  await expect(strip(first.f)).toBeHidden();
  const f = await loadedAgain(page, first);
  await links(first.res, SESSION);
  await paneItem(page, first.res, 'Show both');
  await view(f).getByRole('textbox').fill('another');
  await view(f).getByRole('textbox').press('Enter');
  await expect.poll(async () => (await told(first.res)).map((a) => a['text'])).toEqual(['another']);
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
