// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The terminal frame says it is ready before xterm.js has loaded, so the permit and the connection
// go on while it loads; what the dashboard says meanwhile (init, focus, the session) waits for the
// terminal and reaches it.

import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, cpState, hostLog, open, resourceFrame, setGlobalHooks, signIn, tab } from '../lib/rt.ts';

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
