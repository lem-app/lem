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

// The alpha slice through the real dashboard, on every engine: the machine
// list, a persistent terminal on each machine, the test app published by
// port, direct and with relay forced (the path read from the frame's
// connection statistics, which the tab shows), deleting the app.

import { test, expect } from '../lib/fixtures.ts';
import { xorshiftSha256 } from '../lib/xorshift.ts';
import {
  D, FULL, MACHINES, asPage, ask, closeTab, connectApp, connectFoundApp, contentFrame, createTerminal, deleteApp, download, go, machineId, open, openButton, relayIdle,
  relayOnly, resourceFrame, signIn, sseUntil, tab, typeIn,
} from '../lib/lem.ts';

// 100 MB each way; through the relay (about 0.5 MB/s) 10 MB unless
// E2E_FULL=1, the same byte-exact checks either way.
const mbOver = (transport: 'direct' | 'relay') => (transport === 'relay' && !FULL ? 10 : 100);
const SEED = 0x1e2e;

test('signed out, then signed in: both machines listed online', async ({ page }) => {
  await page.goto(D);
  await expect(page.getByRole('link', { name: 'Sign in with Test IdP' })).toBeVisible();
  await signIn(page);
  const list = page.getByRole('list', { name: 'Machines' });
  for (const m of [MACHINES.a, MACHINES.b]) await expect(list.getByRole('listitem').filter({ hasText: m })).toContainText('online');
});

async function sttySize(page: import('@playwright/test').Page, f: import('@playwright/test').Frame): Promise<string> {
  const mark = `sz${Date.now() % 100000}`;
  await typeIn(page, f, `echo ${mark} $(stty size) ${mark}\r`, new RegExp(`${mark} \\d+ \\d+ ${mark}`));
  const text = await f.locator('.lem-test-rows').innerText();
  const all = [...text.matchAll(new RegExp(`${mark} (\\d+ \\d+) ${mark}`, 'g'))];
  return all.at(-1)?.[1] ?? '';
}

for (const transport of ['direct', 'relay'] as const) {
  test(`a terminal on each machine (${transport}): input, resize, close the tab and reattach to the same shell`, async ({ page }) => {
    test.setTimeout(240_000);
    await signIn(page);
    // The quota is the user's: start with nothing left by earlier specs.
    if (transport === 'relay') await relayIdle(page);
    for (const m of ['a', 'b'] as const) {
      const t = await createTerminal(page, await machineId(page, m));
      await open(page, t);
      if (transport === 'relay') {
        await relayOnly(page, t);
        await expect(tab(page, t)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
      }
      await expect(tab(page, t)).toHaveAttribute('data-path', transport, { timeout: 30_000 });
      const f = await resourceFrame(page, t);
      const mark = `m${Date.now() % 1000000}`;
      await typeIn(page, f, `export MARK=${mark}; echo got-$MARK\r`, `got-${mark}`);
      // Resize: the frame fits xterm to its slot and sends the PTY size.
      const before = await sttySize(page, f);
      const vp = page.viewportSize() ?? { width: 1280, height: 720 };
      await page.setViewportSize({ width: vp.width - 300, height: vp.height - 200 });
      await expect.poll(() => sttySize(page, f), { timeout: 20_000 }).not.toBe(before);
      await page.setViewportSize(vp);
      // Close the tab, open it again: the same shell.
      await closeTab(page, t);
      await open(page, t);
      const g = await resourceFrame(page, t);
      await typeIn(page, g, 'echo again-$MARK\r', `again-${mark}`);
      await closeTab(page, t);
    }
  });
}

// The control plane keeps no operation result: one that arrives while the
// page's signaling socket is reconnecting goes nowhere. The socket here is
// closed from the page's side in place of delivering the final result; the
// dashboard opens a new one, resends the same document under the same key,
// and the engine answers from its operation log (ADR-0004 §3.4).
test('a final operation result lost to a signaling reconnect: the page resends and gets it', async ({ page }) => {
  let sockets = 0;
  let dropped = 0;
  await page.routeWebSocket(/\/v1\/signaling(\?user=[^&]*)?$/, (ws) => {
    sockets++;
    const server = ws.connectToServer();
    server.onMessage((m) => {
      if (dropped === 0 && typeof m === 'string' && m.includes('"type":"operation.result"') && /"state":"(succeeded|failed)"/.test(m)) {
        dropped++;
        ws.close({ code: 4000, reason: 'e2e: closed before the result' });
        server.close();
        return;
      }
      ws.send(m);
    });
  });
  const posts: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url() === `${D}/v1/operations`) posts.push(r.postData() ?? '');
  });
  await signIn(page);
  const t = await createTerminal(page, await machineId(page, 'a'));
  expect(dropped, 'the final result was withheld once').toBe(1);
  expect(sockets, 'signaling reopened').toBeGreaterThanOrEqual(2);
  expect(posts.length, 'the document was sent again').toBeGreaterThanOrEqual(2);
  expect(new Set(posts).size, 'a resend is the same bytes').toBe(1);
  // The page came back from it: the terminal was created and opened.
  await expect(tab(page, t)).toHaveAttribute('data-status', 'open');
  const r = await page.request.get(`${D}/v1/machines/${t.machine}/resources`, { headers: await asPage(page) });
  const same = ((await r.json()) as { resources: { label: string }[] }).resources.filter((x) => x.label === t.label);
  expect(same, 'the resend created nothing more').toHaveLength(1);
});

test('the engine restarts: the terminal reattaches to the same shell', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'one restart per run is enough; Chromium is the required engine');
  await signIn(page);
  const t = await createTerminal(page, await machineId(page, 'a'));
  await open(page, t);
  const f = await resourceFrame(page, t);
  const mark = `r${Date.now() % 1000000}`;
  await typeIn(page, f, `export SURVIVOR=${mark}-$$; echo pid-$SURVIVOR\r`, `pid-${mark}-`);
  const pid = new RegExp(`pid-${mark}-(\\d+)`).exec(await f.locator('.lem-test-rows').innerText())?.[1];
  await ask('restart a-engine');
  await expect(tab(page, t)).not.toHaveAttribute('data-status', 'open', { timeout: 60_000 });
  await expect.poll(async () => { const r = await page.request.get(`${D}/v1/machines`, { headers: await asPage(page) }); return r.ok() && JSON.stringify(await r.json()).includes('"online":true'); }, { timeout: 60_000 }).toBe(true);
  await closeTab(page, t);
  await open(page, t);
  const g = await resourceFrame(page, t);
  await typeIn(page, g, 'echo same-$SURVIVOR\r', `same-${mark}-${pid}`);
});

for (const transport of ['direct', 'relay'] as const) {
  test(`the test app (${transport}): cookie login across a reload, WebSocket echo`, async ({ page }) => {
    await signIn(page);
    // The quota is the user's: start with nothing left by earlier specs.
    if (transport === 'relay') await relayIdle(page);
    const app = await connectApp(page, await machineId(page, 'b'));
    await open(page, app);
    if (transport === 'relay') {
      await relayOnly(page, app);
      await expect(tab(page, app)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
    }
    await expect(tab(page, app)).toHaveAttribute('data-path', transport, { timeout: 30_000 });
    let f = await contentFrame(page, app);
    expect(await f.evaluate(async () => (await (await fetch('/login', { method: 'POST' })).json()) as unknown)).toEqual({ ok: true });
    expect(await f.evaluate(async () => (await (await fetch('/me')).json()) as { auth: boolean })).toMatchObject({ auth: true });
    // HttpOnly stays out of document.cookie; the other is mirrored.
    expect(await f.evaluate(() => document.cookie)).toBe('pref=visible');
    await page.reload();
    await open(page, app);
    f = await contentFrame(page, app);
    expect(await f.evaluate(async () => (await (await fetch('/me')).json()) as { auth: boolean }), 'the session survives a reload').toMatchObject({ auth: true });
    const echo = await f.evaluate(
      () =>
        new Promise<string>((resolve, reject) => {
          const ws = new WebSocket(`wss://${location.host}/ws`);
          ws.onopen = () => ws.send('ping over lem');
          ws.onmessage = (e) => resolve(String(e.data));
          ws.onerror = () => reject(new Error('ws error'));
          setTimeout(() => reject(new Error('ws timeout')), 15_000);
        }),
    );
    expect(echo).toBe('ping over lem');
  });
}

// App discovery (ADR-0004 §4.4): machine b's engine lists the test app's
// port 8082, which no spec types, with the page title its GET / gave;
// picking it connects it, the app answers, and once deleted it is listed
// again. Its engine, at control version 3, seals the list to the page.
test('Connect an app lists what the machine serves; picking a port connects it', async ({ page }) => {
  test.setTimeout(180_000);
  await signIn(page);
  const b = await machineId(page, 'b');
  // "lem e2e testapp · 8082 · testapp": the title, the port, the process
  // name when the engine could read it.
  const row = /^lem e2e testapp · 8082( · testapp)?$/;
  const app = await connectFoundApp(page, b, row, 8082);
  const f = await contentFrame(page, app);
  await expect(f.locator('#port')).toHaveText('8082');
  await closeTab(page, app);
  await deleteApp(page, app);
  // Deleted, it is listed again (a port that is an app is left out).
  await go(page, `/machines/${b}`);
  await page.getByRole('main').getByRole('button', { name: 'Connect app', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect an app' });
  await expect(dialog.getByRole('list', { name: 'Found on this machine' }).getByRole('button', { name: row })).toBeVisible({ timeout: 30_000 });
  await dialog.getByRole('button', { name: 'Cancel' }).click();
});

test('the test app: an SSE stream runs past 60 s', async ({ page }) => {
  test.setTimeout(180_000);
  await signIn(page);
  const app = await connectApp(page, await machineId(page, 'a'));
  await open(page, app);
  const f = await contentFrame(page, app);
  const last = await sseUntil(f, 65);
  expect(last).toBe('tick 65');
});

for (const transport of ['direct', 'relay'] as const) {
  test(`the test app (${transport}): bulk upload and download, byte-exact, then the app is deleted`, async ({ page }) => {
    const MB = mbOver(transport);
    // Over the relay 100 MB takes about 200 s each way in the harness
    // (coturn's max-bps, docs/operations/coturn.md, and the runner's CPU).
    test.setTimeout(MB === 100 && transport === 'relay' ? 600_000 : 240_000);
    await signIn(page);
    // The quota is the user's: start with nothing left by earlier specs.
    if (transport === 'relay') await relayIdle(page);
    const app = await connectApp(page, await machineId(page, 'a'));
    await open(page, app);
    if (transport === 'relay') {
      await relayOnly(page, app);
      await expect(tab(page, app)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
    }
    await expect(tab(page, app)).toHaveAttribute('data-path', transport, { timeout: 30_000 });
    const f = await contentFrame(page, app);
    const size = MB * 1024 * 1024;
    let t0 = Date.now();
    const up = await f.evaluate(
      async ({ size, seed }) => {
        const buf = new Uint8Array(size);
        const view = new DataView(buf.buffer);
        let x = seed >>> 0;
        for (let i = 0; i < size; i += 4) {
          x ^= x << 13;
          x >>>= 0;
          x ^= x >>> 17;
          x ^= x << 5;
          x >>>= 0;
          view.setUint32(i, x, true);
        }
        const r = await fetch(`/upload?seed=${seed}`, { method: 'POST', body: new Blob([buf]) });
        const text = await r.text();
        if (r.status !== 200) throw new Error(`upload answered ${r.status}: ${text.slice(0, 200)}`);
        return JSON.parse(text) as { bytes: number; sha256: string; first_bad: number };
      },
      { size, seed: SEED },
    );
    console.log(`${transport}: ${MB} MB up in ${Math.round((Date.now() - t0) / 1000)} s`);
    expect(up.bytes).toBe(size);
    expect(up.first_bad, 'the app saw a byte that differs from what was sent').toBe(-1);
    expect(up.sha256).toBe(xorshiftSha256(SEED, size));
    t0 = Date.now();
    const down = await download(f, MB, SEED);
    console.log(`${transport}: ${MB} MB down in ${Math.round((Date.now() - t0) / 1000)} s`);
    expect(down.bytes).toBe(size);
    expect(down.firstBad, 'a downloaded byte differs from what the app sent').toBe(-1);
    // Delete it from the machine page: it leaves the list and its tab ends.
    await page.goto(`${D}/machines/${app.machine}`);
    await deleteApp(page, app);
    await expect(openButton(page, app)).toHaveCount(0, { timeout: 30_000 });
  });
}
