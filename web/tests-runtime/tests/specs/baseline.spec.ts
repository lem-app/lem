// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// The alpha flow on every engine: sign in, machines, a terminal and an app
// in their own frames, direct and relay-only, sign out.

import { expect, test } from '../lib/fixtures.ts';
import { D, RES, activateFrame, contentFrame, cpState, hostLog, open, originOf, relayOnly, resourceFrame, signIn, tab } from '../lib/rt.ts';

// Every frame's console, for diagnosing an engine.
test.beforeEach(({ page }) => {
  page.on('pageerror', (e) => console.log(`[pageerror] ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') console.log(`[console ${m.type()}] ${m.location().url}: ${m.text()}`);
  });
});

test('signed out, then signed in: the machine list', async ({ page }) => {
  await page.goto(D);
  await expect(page.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/auth/login?issuer=fake&return_to=%2F');
  await signIn(page);
  const list = page.getByRole('list', { name: 'Machines' });
  await expect(list.getByRole('listitem').filter({ hasText: 'alpha' })).toContainText('online');
  await expect(list.getByRole('listitem').filter({ hasText: 'beta' })).toContainText('online');
});

test('a terminal on each machine, in its own origin, over the direct path', async ({ page }) => {
  await signIn(page);
  for (const r of [RES.termA, RES.termB]) {
    await open(page, r);
    await expect(tab(page, r)).toHaveAttribute('data-path', 'direct');
    const f = await resourceFrame(page, r);
    await expect(f.locator('.lem-test-rows')).toContainText(`lem-rt shell ${r.id} on ${r.machine}`);
    await activateFrame(page, f);
    await f.locator('.xterm').click();
    await page.keyboard.type('echo hello\r');
    await expect(f.locator('.lem-test-rows')).toContainText('echo hello');
  }
  const stdin = await hostLog('stdin');
  const typed = stdin.filter((l) => l.terminal === RES.termB.id).map((l) => String(l.data)).join('');
  expect(typed).toContain('echo hello\r');
});

test('an app: documents, cookies in the jar, WebSocket with subprotocol', async ({ page }) => {
  await signIn(page);
  await open(page, RES.a1);
  const f = await contentFrame(page, RES.a1);
  const who = await f.evaluate(async () => {
    await fetch('/login');
    return (await fetch('/whoami')).json() as Promise<{ cookie: string; app: string }>;
  });
  expect(who.app).toBe(RES.a1.id);
  expect(who.cookie).toContain(`sid=${RES.a1.id}-session`);
  // HttpOnly stays out of document.cookie; the other is mirrored.
  expect(await f.evaluate(() => document.cookie)).toBe('pref=visible');
  const echo = await f.evaluate(
    () =>
      new Promise<{ protocol: string; data: string }>((resolve, reject) => {
        const ws = new WebSocket(`wss://${location.host}/ws`, ['chat.v1', 'other']);
        ws.onopen = () => ws.send('ping');
        ws.onmessage = (e) => resolve({ protocol: ws.protocol, data: String(e.data) });
        ws.onerror = () => reject(new Error('ws error'));
        setTimeout(() => reject(new Error('ws timeout')), 10_000);
      }),
  );
  expect(echo).toEqual({ protocol: 'chat.v1', data: 'ping' });
  const syn = (await hostLog('syn')).filter((l) => l.type === 'websocket' && l.pathname === '/ws').at(-1);
  expect(syn?.headers).toMatchObject({ cookie: expect.stringContaining('sid='), origin: await originOf(RES.a1), 'sec-websocket-protocol': 'chat.v1, other' });
});

test('relay only: the path is the relay, and only relay candidates leave the browser', async ({ page }) => {
  await signIn(page);
  await open(page, RES.termA);
  await relayOnly(page, RES.termA);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-path', 'relay', { timeout: 30_000 });
  const conn = (await cpState()).connections.filter((c) => c.resource === RES.termA.id).at(-1);
  expect(conn?.transport).toBe('relay');
  const cands = (await hostLog('browser-candidates')).filter((l) => l.cid === conn?.cid);
  expect(cands.length).toBeGreaterThan(0);
  for (const c of cands) expect(String(c.candidate), '[secure] relay-only').toMatch(/ typ relay/);
});

test('sign out: the session is revoked and the frames are gone', async ({ page }) => {
  await signIn(page);
  await open(page, RES.termA);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
  expect(page.frames().filter((f) => f.url().includes('.u.lem.test')).length).toBe(0);
  const r = await page.request.get(`${D}/v1/machines`);
  expect(r.status()).toBe(401);
});
