// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A terminal just opened takes what is typed from the first key, with no press in it. Until it is
// typed in, nothing here may run in its frame, a trace included: Playwright runs it as an act of the
// user's, after which WebKit lets the frame take the focus.

import type { Page } from '@playwright/test';
import { agent, view } from '../lib/agent.ts';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, closePane, hostLog, hostPrint, hostSessions, open, paneHead, paneItem, resourceFrame, setHooks, signIn, tab, type Res } from '../lib/rt.ts';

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

// Its page late, the dashboard is done with the press by then and starts the terminal at once. Chromium
// loses the keys of a frame focused before its page comes and again so soon after.
test("a terminal opened by a session's row on Home has the keys, also when its page comes late", async ({ page }) => {
  await hostSessions(RES.termA, [{ terminal: RES.termA.id, title: 'Fix the login', folder: '/home/rt/dev/api', state: 'idle', since: Date.now() }]);
  try {
    await signIn(page);
    await setHooks(page, ['agent-view']);
    await page.goto(D);
    await page.route('**/__bb/term', async (r) => {
      await new Promise((ok) => setTimeout(ok, 500)); // wait-ok: how late the page is
      await r.continue();
    });
    const t0 = Date.now();
    await page.getByRole('main').getByRole('button', { name: /Fix the login/ }).click();
    await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
    await page.keyboard.type('ls -l', { delay: 40 });
    await expect.poll(() => typedSince(t0, RES.termA)).toBe('ls -l');
  } finally {
    await hostSessions(RES.termA, 'refuse');
  }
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

for (const [when, wait] of [['at once', 0], ['after a while', RETRIES_OVER_MS]] as const)
  for (const [platform, copy] of [['Linux x86_64', 'Control+c'], ['MacIntel', 'Meta+c']] as const)
    test(`${copy} over the history of a terminal opened and scrolled ${when} copies what was dragged over, and the shell gets nothing`, async ({ page }) => {
      await page.addInitScript((platform) => {
        Object.defineProperty(Navigator.prototype, 'platform', { get: () => platform });
        if (window === top) {
          const w = window as unknown as { __copied: string[] };
          w.__copied = [];
          addEventListener('message', (e: MessageEvent<{ copied?: string } | null>) => {
            if (typeof e.data?.copied === 'string') w.__copied.push(e.data.copied);
          });
          return;
        }
        const set = DataTransfer.prototype.setData;
        DataTransfer.prototype.setData = function (this: DataTransfer, type: string, copied: string) {
          top?.postMessage({ copied }, '*');
          set.call(this, type, copied);
        };
      }, platform);
      await signIn(page);
      const t0 = Date.now();
      await open(page, RES.termA);
      await hostPrint(RES.termA, '\x1b[?1049halt screen\r\n$ ');
      await page.waitForTimeout(wait); // wait-ok: no event marks the last retry
      const frame = page.locator('iframe[title^="Terminal:"]');
      await expect.poll(async () => (await frame.boundingBox())?.height, 'the pane is laid out').toBeGreaterThan(0);
      const box = (await frame.boundingBox())!;
      const asked = async () => (await hostLog('history')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).length;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await expect.poll(async () => {
        await page.mouse.wheel(0, -120);
        return asked();
      }).toBeGreaterThan(0);
      await page.waitForTimeout(500); // wait-ok: looking into the frame would be an act in it
      await page.mouse.move(box.x + 6, box.y + 14);
      await page.mouse.down();
      await page.mouse.move(box.x + 200, box.y + 74, { steps: 6 });
      await page.mouse.up();
      await page.keyboard.press(copy);
      await expect.poll(() => page.evaluate(() => (window as unknown as { __copied: string[] }).__copied.join())).toContain('history-');
      expect(await typedSince(t0, RES.termA)).toBe('');
      await page.keyboard.press('z');
      await expect.poll(() => typedSince(t0, RES.termA)).toBe('z');
    });

test('what is typed into the Files panel of a terminal just opened does not reach its shell', async ({ page }) => {
  await signIn(page);
  const t0 = Date.now();
  await open(page, RES.termA);
  await page.waitForTimeout(RETRIES_OVER_MS); // wait-ok: no event marks the last retry
  await paneItem(page, RES.termA, 'Files');
  await page.keyboard.type('Make', { delay: 40 });
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-files input')).toHaveValue('Make');
  expect(await typedSince(t0, RES.termA)).toBe('');
});
