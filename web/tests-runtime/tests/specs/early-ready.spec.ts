// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The terminal frame says it is ready before xterm.js has loaded, so the permit and the connection
// go on while it loads; what the dashboard says meanwhile (init, focus, the session) waits for the
// terminal and reaches it.

import { expect, test } from '../lib/fixtures.ts';
import { RES, activate, activateFrame, contentFrame, cpState, hostLog, open, resourceFrame, setGlobalHooks, signIn, splitOpen, tab } from '../lib/rt.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test.afterEach(async () => {
  await setGlobalHooks([]);
});

test('xterm.js held back: the permit is asked for before it arrives, and the terminal opens and takes keys once it has', async ({ page }) => {
  await setGlobalHooks(['hold-xterm-3000']);
  await signIn(page);
  const asked = Date.now();
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText(`lem-rt shell ${RES.termA.id} on ${RES.termA.machine}`);
  const s = await cpState();
  const conn = s.connections.filter((c) => c.resource === RES.termA.id && c.at >= asked)[0];
  const held = s.held.filter((h) => h.at >= asked)[0];
  if (!conn) throw new Error('no permit was asked for');
  if (!held) throw new Error('xterm.js was not held back');
  expect(conn.at, 'the permit was asked for while xterm.js was still held back').toBeLessThan(held.at);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-path', 'direct');
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await page.keyboard.type('echo early\r');
  await expect(f.locator('.lem-test-rows')).toContainText('echo early');
  const typed = (await hostLog('stdin')).filter((l) => l.terminal === RES.termA.id).map((l) => String(l.data)).join('');
  expect(typed).toContain('echo early\r');
});

test('xterm.js held back and nothing else done: the keys go to the terminal once it is built', async ({ page }) => {
  await setGlobalHooks(['hold-xterm-2500']);
  await signIn(page);
  const t0 = Date.now();
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText(`lem-rt shell ${RES.termA.id} on ${RES.termA.machine}`);
  await page.keyboard.type('echo kept\r');
  await expect(f.locator('.lem-test-rows')).toContainText('echo kept');
  const typed = (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).map((l) => String(l.data)).join('');
  expect(typed).toContain('echo kept\r');
});

// The person opens a terminal beside an app, then goes back to the app and types while the terminal
// still loads: the focus the terminal was given at open is theirs no longer, and the terminal must
// not take the keys back once it is built.
for (const HOLD of [1500, 4000]) {
  test(`xterm.js held back ${HOLD} ms, the person moves to another pane: the keys stay where they went`, { tag: '@security' }, async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await signIn(page);
    await open(page, RES.a1);
    const a1 = await contentFrame(page, RES.a1);
    await a1.evaluate(() => {
      const i = document.createElement('input');
      i.id = 'grab';
      i.setAttribute('aria-label', 'grab');
      document.body.prepend(i);
    });
    await setGlobalHooks([`hold-xterm-${HOLD}`]);
    await splitOpen(page, RES.a1, RES.termA, { expectOpen: false });
    await sleep(300);
    await activate(page, RES.a1);
    await a1.locator('#grab').click();
    const t0 = Date.now();
    await page.keyboard.type('pre', { delay: 40 });
    const f = await resourceFrame(page, RES.termA);
    await expect(f.locator('.xterm')).toHaveCount(1, { timeout: 15_000 });
    await sleep(1500);
    await page.keyboard.type('post', { delay: 40 });
    await sleep(800);
    const stdin = (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).map((l) => String(l.data)).join('');
    expect(stdin, 'the terminal took keys typed after the person moved on').toBe('');
    await expect(a1.locator('#grab')).toHaveValue('prepost');
    await expect(page.getByTestId('toast'), 'no focus-guard warning').toHaveCount(0);
  });
}

// Failed at once where no permit was asked for yet; where one was, after the dashboard's relay
// fallback (15 s, which the frame's word does not hasten) and its wait for a fingerprint (10 s),
// which a broken frame never sends. Never open on the way.
test('xterm.js does not load: the terminal never shows open, and shows the connection failed', async ({ page }) => {
  test.setTimeout(60_000);
  await setGlobalHooks(['refuse-xterm']);
  await signIn(page);
  await open(page, RES.termA, { expectOpen: false });
  const seen = new Set<string>();
  const until = Date.now() + 35_000;
  let status = '';
  while (Date.now() < until && status !== 'failed') {
    status = (await tab(page, RES.termA).getAttribute('data-status')) ?? '';
    seen.add(status);
    await page.waitForTimeout(200);
  }
  expect([...seen], 'never open').not.toContain('open');
  expect(status).toBe('failed');
  await page.waitForTimeout(2_000);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'failed');
});
