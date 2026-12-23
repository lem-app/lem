// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A terminal just opened takes what is typed from the first key, with no press in it. Until it is
// typed in, nothing here may run in its frame, a trace included: Playwright runs it as an act of the
// user's, after which WebKit lets the frame take the focus.

import type { Page } from '@playwright/test';
import { agent, view } from '../lib/agent.ts';
import { expect, test } from '../lib/fixtures.ts';
import { RES, closePane, hostLog, open, paneHead, paneItem, resourceFrame, signIn, type Res } from '../lib/rt.ts';

test.use({ trace: 'off' });

// Past GRID_RETRY.for (term.js), from the last time the grid was given the focus.
const RETRIES_OVER_MS = 2500;

const typedSince = async (t0: number, r: Res) =>
  (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === r.id).map((l) => String(l.data)).join('');

const FIRST: [what: string, type: (page: Page) => Promise<void>, sent: string][] = [
  ['a word', (page) => page.keyboard.type('ls -l', { delay: 40 }), 'ls -l'],
  ['a capital', (page) => page.keyboard.type('Make', { delay: 40 }), 'Make'],
  ['Enter', (page) => page.keyboard.press('Enter'), '\r'],
  ['the up arrow', (page) => page.keyboard.press('ArrowUp'), '\x1b[A'],
  ['Ctrl+C', (page) => page.keyboard.press('Control+c'), '\x03'],
];

// The first: WebKit lets the first frame of a browser just started take the focus.
test('a terminal just opened takes nothing typed in a field of the dashboard', async ({ page }) => {
  await signIn(page);
  const t0 = Date.now();
  await open(page, RES.termB);
  await paneItem(page, RES.termB, 'Rename…');
  const name = page.getByRole('dialog', { name: 'Rename terminal' }).getByRole('textbox', { name: 'Name' });
  await expect(name).toBeFocused();
  await page.keyboard.type('Make', { delay: 40 });
  await expect(name).toHaveValue('Make');
  expect(await typedSince(t0, RES.termB)).toBe('');
});

for (const [when, wait] of [['at once', 0], ['after a while', RETRIES_OVER_MS]] as const)
  for (const [what, type, sent] of FIRST)
    test(`${what} typed ${when} into a terminal just opened reaches its shell whole`, async ({ page }) => {
      await signIn(page);
      const t0 = Date.now();
      await open(page, RES.termB);
      await page.waitForTimeout(wait); // wait-ok: no event marks the last retry
      await type(page);
      await expect.poll(() => typedSince(t0, RES.termB)).toBe(sent);
      await page.waitForTimeout(300); // wait-ok: no event marks a key that was never sent
      expect(await typedSince(t0, RES.termB), 'sent more than once').toBe(sent);
    });

test('a terminal opened again on its Agent view: what is typed with no press goes neither into the message box nor to the shell', async ({ page }) => {
  await agent.on();
  try {
    await signIn(page);
    const t0 = Date.now();
    await open(page, RES.termA);
    await agent.can('queue');
    await agent.session();
    await paneHead(page, RES.termA).getByRole('group', { name: 'View' }).getByRole('button', { name: 'Agent', exact: true }).click();
    await closePane(page, RES.termA);
    await open(page, RES.termA);
    await page.waitForTimeout(RETRIES_OVER_MS); // wait-ok: no event marks the last retry
    await page.keyboard.type('Fix it', { delay: 40 });
    const f = await resourceFrame(page, RES.termA);
    await expect(view(f).getByRole('textbox')).toHaveValue('');
    expect(await typedSince(t0, RES.termA)).toBe('');
  } finally {
    await agent.off();
  }
});

test('once a terminal has had the focus, a key typed at nothing in it is dropped', async ({ page }) => {
  await signIn(page);
  const t0 = Date.now();
  await open(page, RES.termB);
  await page.keyboard.type('a');
  await expect.poll(() => typedSince(t0, RES.termB)).toBe('a');
  const f = await resourceFrame(page, RES.termB);
  await f.evaluate(() => (document.activeElement as HTMLElement).blur());
  await page.keyboard.type('b');
  await page.waitForTimeout(300); // wait-ok: no event marks a key that was never sent
  expect(await typedSince(t0, RES.termB)).toBe('a');
});
