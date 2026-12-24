// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The Agent view's own appearance: the app's light by default, on a light or a dark device alike,
// since the app has no dark yet; the terminal's look when chosen, kept on the device with the terminal's, and only names and numbers from outside.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, originOf, setHooks } from '../lib/rt.ts';
import { STORY, agent, layoutButton, says, terminal, view } from '../lib/agent.ts';

test.beforeEach(() => agent.on());
test.afterEach(() => agent.off());

const KEY = 'lem.terminal.look.v1';
const LIGHT = 'rgb(252, 251, 247)';

async function opened(page: Page): Promise<Frame> {
  const f = await terminal(page);
  await agent.session();
  await agent.say(...STORY, says('c1', 'Run `npm test` again.'));
  await activateFrame(page, f);
  await layoutButton(f, 'Agent').click();
  await expect(view(f)).toBeVisible();
  // The last message, with its code, is drawn some time after the view: what is read is there.
  await expect(code(f)).toBeVisible();
  return f;
}

const code = (f: Frame) => f.locator('.lem-agent .lem-md code').last();

/** What the view is drawn in. */
const drawn = (f: Frame) =>
  f.evaluate(() => {
    const v = document.querySelector('.lem-agent') as HTMLElement;
    const s = getComputedStyle(v);
    const code = [...document.querySelectorAll('.lem-agent .lem-md code')].at(-1);
    return {
      look: document.body.dataset['agentLook'] ?? null,
      bg: s.backgroundColor,
      font: s.fontFamily,
      size: s.fontSize,
      code: code === undefined ? null : getComputedStyle(code).fontFamily,
    };
  });

/** Posts msgs to the frame from the dashboard's own window, as D does. */
async function post(f: Frame, msgs: unknown[]): Promise<void> {
  const origin = await originOf(RES.termA);
  const el = await f.frameElement();
  await el.evaluate(
    (iframe, { origin, msgs }) => {
      for (const m of msgs) (iframe as HTMLIFrameElement).contentWindow?.postMessage(m, origin);
    },
    { origin, msgs },
  );
}

test.describe('on a light device', () => {
  test.use({ colorScheme: 'light' });
  test('by default it is the app: its cream, its typeface from the frame\'s own origin, code in monospace', async ({ page }) => {
    const f = await opened(page);
    await expect.poll(async () => (await drawn(f)).bg).toBe(LIGHT);
    const d = await drawn(f);
    expect(d).toMatchObject({ look: 'light', size: '14px' });
    expect(d.font).toContain('Instrument Sans');
    expect(d.code).toContain('monospace');
    expect(await f.evaluate(async () => (await document.fonts.load('14px "Instrument Sans"')).length > 0), 'the app\'s typeface did not load').toBe(true);
  });
});

test.describe('on a dark device', () => {
  test.use({ colorScheme: 'dark' });
  test('by default it stays the app\'s light', async ({ page }) => {
    const f = await opened(page);
    await expect.poll(async () => (await drawn(f)).look).toBe('light');
    expect((await drawn(f)).bg).toBe(LIGHT);
  });
  test('a Dark kept by an earlier build reads as the app\'s light', async ({ page }) => {
    await page.addInitScript((key) => localStorage.setItem(key, JSON.stringify({ agent: { theme: 'dark', size: 14, mono: false } })), KEY);
    const f = await opened(page);
    await expect.poll(async () => (await drawn(f)).look).toBe('light');
    expect((await drawn(f)).bg).toBe(LIGHT);
  });
});

test('Match the terminal is the terminal\'s colours and the page\'s sans-serif, as before', async ({ page }) => {
  await page.addInitScript(
    (key) => localStorage.setItem(key, JSON.stringify({ theme: 'lem-dark', font: 'Fira Code', agent: { theme: 'terminal', size: 16, mono: true } })),
    KEY,
  );
  const f = await opened(page);
  await expect.poll(async () => (await drawn(f)).look).toBe('terminal');
  const d = await drawn(f);
  expect(d).toMatchObject({ bg: 'rgb(0, 0, 0)', size: '16px' });
  expect(d.font).not.toContain('Instrument Sans');
  expect(d.code).toContain('Fira Code');
});

test('a bad Agent view value is refused: by the dashboard from storage, and by the frame from a message', { tag: '@security' }, async ({ page }) => {
  await page.addInitScript(
    (key) => localStorage.setItem(key, JSON.stringify({ agent: { theme: 'url(https://evil.test/x)', size: '99px', bg: 'red' } })),
    KEY,
  );
  const f = await opened(page);
  // Storage's value is dropped: the default, the app's light.
  await expect.poll(async () => (await drawn(f)).bg).toBe(LIGHT);
  const before = await drawn(f);
  const base = {
    bg: '#102030',
    fg: '#ffffff',
    cursor: '#ffffff',
    sel: '#ffffff4d',
    ansi: Array.from({ length: 16 }, () => '#808080'),
    lh: 100,
    weight: 400,
    pad: 4,
    shape: 'block',
  };
  await post(f, [
    { v: 1, t: 'look', look: { ...base, agent: { scheme: 'url(https://evil.test/x)', size: 14, mono: false } } },
    { v: 1, t: 'look', look: { ...base, agent: { scheme: 'terminal', size: 14, mono: false, bg: 'url(https://evil.test/x)' } } },
    { v: 1, t: 'look', look: { ...base, agent: { scheme: 'terminal', size: '14px;color:red', mono: false } } },
    { v: 1, t: 'look', look: { ...base, agent: { scheme: '#ff0000', size: 14, mono: false } } },
  ]);
  await page.waitForTimeout(800);
  expect(await drawn(f), 'a bad look changed the Agent view').toEqual(before);
  const styles = await f.evaluate(() => [...document.querySelectorAll('[style]')].map((e) => e.getAttribute('style') ?? ''));
  expect(styles.filter((s) => s.includes('evil') || s.includes('color:red'))).toEqual([]);
  // The same channel takes a good one.
  await post(f, [{ v: 1, t: 'look', look: { ...base, agent: { scheme: 'terminal', size: 18, mono: false } } }]);
  await expect.poll(async () => (await drawn(f)).bg).toBe('rgb(16, 32, 48)');
  expect((await drawn(f)).size).toBe('18px');
});

test('chosen in Settings, it changes an open Agent view at once, and a reload keeps it', async ({ page, context }) => {
  const f = await opened(page);
  await expect.poll(async () => (await drawn(f)).bg).toBe(LIGHT);
  const settings = await context.newPage();
  await settings.goto(page.url());
  await setHooks(settings, ['agent-view']);
  await settings.goto(new URL('/settings/appearance', page.url()).toString());
  const section = settings.getByRole('region', { name: 'Agent view' });
  const theme = section.getByLabel('Theme');
  // Read through an assertion, not allTextContents(): the latter, then selectOption, crashes the
  // page in Playwright's Firefox, with or without an open Agent view.
  await expect(theme.locator('option')).toHaveText(['Match the app', 'Match the terminal']);
  await theme.selectOption({ label: 'Match the terminal' });
  await section.getByRole('slider', { name: 'Text size' }).fill('17');
  await expect.poll(async () => (await drawn(f)).look, 'the open view did not change').toBe('terminal');
  await expect.poll(async () => (await drawn(f)).size).toBe('17px');
  await settings.close();
  await page.reload();
  const g = await opened(page);
  await expect.poll(async () => (await drawn(g)).look).toBe('terminal');
  expect((await drawn(g)).size).toBe('17px');
});
