// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { createHash } from 'node:crypto';
import type { Page } from '@playwright/test';
import { test, expect } from '../lib/fixtures.ts';
import { xorshiftSha256 } from '../lib/xorshift.ts';
import {
  D, FULL, MACHINES, asPage, ask, closeTab, connectApp, connectFoundApp, contentFrame, createTerminal, deleteApp, download, go, machineId, open, openButton, relayIdle,
  relayOnly, resourceFrame, signIn, sseUntil, tab, typeIn,
} from '../lib/lem.ts';

// The relay runs at about 0.5 MB/s, so it moves 10 MB unless E2E_FULL=1.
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
    // The relay quota is per user: clear what earlier specs left.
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
      const before = await sttySize(page, f);
      const vp = page.viewportSize() ?? { width: 1280, height: 720 };
      await page.setViewportSize({ width: vp.width - 300, height: vp.height - 200 });
      await expect.poll(() => sttySize(page, f), { timeout: 20_000 }).not.toBe(before);
      await page.setViewportSize(vp);
      await closeTab(page, t);
      await open(page, t);
      const g = await resourceFrame(page, t);
      await typeIn(page, g, 'echo again-$MARK\r', `again-${mark}`);
      await closeTab(page, t);
    }
  });
}

/** The end of what the terminal printed, scrollback included, a wrapped line in one piece. */
function printed(f: import('@playwright/test').Frame): Promise<string> {
  return f.evaluate(() => {
    interface Line { isWrapped: boolean; translateToString(trimRight: boolean): string }
    const { term } = (window as unknown as { __lemT: { term: { buffer: { active: { length: number; getLine(i: number): Line | undefined } } } } }).__lemT;
    const b = term.buffer.active;
    let text = '';
    for (let i = Math.max(0, b.length - 500); i < b.length; i++) {
      const line = b.getLine(i);
      text += (line?.isWrapped ? '' : '\n') + (line?.translateToString(true) ?? '');
    }
    return text;
  });
}

// A paste is one input event of any size, sent as many stream frames: here into a real shell's
// PTY, which takes it no faster than cat reads, with the echo coming back the other way. Lines,
// since a terminal in line mode holds no line over 4 KiB; cat's terminal has no bracketed paste.
for (const [name, bytes] of [['200 KiB', 200 * 1024], ['2 MiB', 2 * 1024 * 1024]] as const) {
  test(`a ${name} paste into cat reaches its file whole`, async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'the engine and its shell are the same for every browser');
    test.setTimeout(240_000);
    await signIn(page);
    const t = await createTerminal(page, await machineId(page, 'a'));
    await open(page, t);
    const f = await resourceFrame(page, t);
    const mark = `p${Date.now() % 1000000}`;
    const file = `/tmp/paste-${mark}`;
    // The quotes keep the typed line from being taken for its own output.
    await typeIn(
      page, f,
      `echo rea''dy-${mark}; cat > ${file}; echo su''m-$(sha256sum < ${file} | cut -c1-16)-$(wc -c < ${file} | tr -d ' ')-end; rm -f ${file}\r`,
      `ready-${mark}`,
    );
    const lines: string[] = [];
    for (let i = 0, n = 0; n < bytes; i++) {
      const line = `${i.toString(36).padStart(6, '0')} the quick brown fox é中😀 jumps over the lazy dog\n`;
      lines.push(line);
      n += Buffer.byteLength(line);
    }
    const text = lines.join('');
    await f.evaluate((p) => {
      const term = (window as unknown as { __lemT: { term: { paste(s: string): void; input(s: string): void } } }).__lemT.term;
      term.paste(p);
      // End of input, at the start of a line.
      term.input('\x04');
    }, text);
    const want = Buffer.from(text);
    const sum = createHash('sha256').update(want).digest('hex').slice(0, 16);
    // Looked for in the scrollback too: where the machine falls behind its own terminal, the
    // kernel prints the sum ahead of the echo it still holds, which then scrolls it off the screen.
    await expect
      .poll(() => printed(f), { message: 'the file is not what was pasted', timeout: 180_000 })
      .toContain(`sum-${sum}-${want.length}-end`);
    await closeTab(page, t);
  });
}

// The control plane keeps no operation results, so one sent while signaling
// reconnects is lost; only a resend under the same key recovers it.
test('a final operation result lost to a signaling reconnect: the page resends and gets it', async ({ page }) => {
  let sockets = 0;
  let dropped = 0;
  await page.routeWebSocket(/\/v1\/signaling(\?user=[^&]*)?$/, (ws) => {
    sockets++;
    const server = ws.connectToServer();
    server.onMessage((m) => {
      // The engine answers once, sealed: the first result is the final one.
      if (dropped === 0 && typeof m === 'string' && m.includes('"type":"operation.result"')) {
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
  const a = await machineId(page, 'a');
  const listed = async () => {
    const r = await page.request.get(`${D}/v1/machines/${a}/resources`, { headers: await asPage(page) });
    return ((await r.json()) as { resources: { ref: { id: string } }[] }).resources.map((x) => x.ref.id);
  };
  const before = await listed();
  const t = await createTerminal(page, a);
  expect(dropped, 'the final result was withheld once').toBe(1);
  expect(sockets, 'signaling reopened').toBeGreaterThanOrEqual(2);
  expect(posts.length, 'the document was sent again').toBeGreaterThanOrEqual(2);
  // The machine answers the repeat from what it ran, so the page sends the same sealed bytes.
  expect(new Set(posts).size, 'a resend is the same bytes').toBe(1);
  await expect(tab(page, t)).toHaveAttribute('data-status', 'open');
  const made = (await listed()).filter((id) => !before.includes(id));
  expect(made, 'the resend created nothing more').toEqual([t.id]);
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
    // The relay quota is per user: clear what earlier specs left.
    if (transport === 'relay') await relayIdle(page);
    const app = await connectApp(page, await machineId(page, 'b'));
    await open(page, app);
    if (transport === 'relay') {
      // A page whose connection goes while it loads stays the error it was answered with.
      await contentFrame(page, app);
      await relayOnly(page, app);
      await expect(tab(page, app)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
    }
    await expect(tab(page, app)).toHaveAttribute('data-path', transport, { timeout: 30_000 });
    let f = await contentFrame(page, app);
    expect(await f.evaluate(async () => (await (await fetch('/login', { method: 'POST' })).json()) as unknown)).toEqual({ ok: true });
    expect(await f.evaluate(async () => (await (await fetch('/me')).json()) as { auth: boolean })).toMatchObject({ auth: true });
    // The HttpOnly session cookie must stay out of document.cookie.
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

// No spec types port 8082, so it can only arrive through discovery.
test('Connect an app lists what the machine serves; picking a port connects it', async ({ page }) => {
  test.setTimeout(180_000);
  await signIn(page);
  const b = await machineId(page, 'b');
  // The process name is shown only when the engine could read it.
  const row = /^lem e2e testapp · 8082( · testapp)?$/;
  const app = await connectFoundApp(page, b, row, 8082);
  const f = await contentFrame(page, app);
  await expect(f.locator('#port')).toHaveText('8082');
  await closeTab(page, app);
  await deleteApp(page, app);
  // A port already connected as an app is left out of the list.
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

/** Must match RelayRate in internal/engine/session/flow.go. */
const RELAY_RATE = 500_000;
type Watched = Window & { connection?: RTCPeerConnection; ice?: string[] };

async function watchConnections(page: Page): Promise<void> {
  await page.addInitScript(() => {
    if (window === window.top) return;
    const w = window as Watched;
    const PC = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends PC {
      constructor(c?: RTCConfiguration) {
        super(c);
        w.connection = this;
        const ice: string[] = (w.ice = []);
        const made = performance.now();
        this.addEventListener('iceconnectionstatechange', () => {
          ice.push(`${this.iceConnectionState} at ${((performance.now() - made) / 1000).toFixed(2)} s`);
        });
      }
    };
  });
}

/** Of the page's latest connections: the bytes sent, and the ICE states of each that was lost. */
async function watched(page: Page): Promise<{ sent: number; lost: string[] }> {
  const all = await Promise.all(
    page.frames().map((f) =>
      f.evaluate(async () => {
        const w = window as Watched;
        let sent = 0;
        (await w.connection?.getStats())?.forEach((r) => {
          if (r.type === 'candidate-pair') sent += r.bytesSent ?? 0;
        });
        return { sent, ice: w.ice ?? [] };
      }),
    ),
  );
  return {
    sent: all.reduce((n, w) => n + w.sent, 0),
    lost: all.filter((w) => w.ice.some((s) => s.startsWith('disconnected'))).map((w) => w.ice.join(', ')),
  };
}

for (const transport of ['direct', 'relay'] as const) {
  test(`the test app (${transport}): bulk upload and download, byte-exact, then the app is deleted`, async ({ page }) => {
    const MB = mbOver(transport);
    // Over the relay 100 MB takes about 200 s each way (coturn's bandwidth
    // cap and the runner's CPU).
    test.setTimeout(MB === 100 && transport === 'relay' ? 600_000 : 240_000);
    await watchConnections(page);
    await signIn(page);
    // The relay quota is per user: clear what earlier specs left.
    if (transport === 'relay') await relayIdle(page);
    const app = await connectApp(page, await machineId(page, 'a'));
    await open(page, app);
    if (transport === 'relay') {
      // A page whose connection goes while it loads stays the error it was answered with.
      await contentFrame(page, app);
      await relayOnly(page, app);
      await expect(tab(page, app)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
    }
    await expect(tab(page, app)).toHaveAttribute('data-path', transport, { timeout: 30_000 });
    const f = await contentFrame(page, app);
    const size = MB * 1024 * 1024;
    const before = await watched(page);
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
    const rate = Math.round((((await watched(page)).sent - before.sent) / (Date.now() - t0)) * 1000);
    console.log(`${transport}: ${MB} MB up in ${Math.round((Date.now() - t0) / 1000)} s, ${rate} bytes sent a second`);
    expect(up.bytes).toBe(size);
    expect(up.first_bad, 'the app saw a byte that differs from what was sent').toBe(-1);
    expect(up.sha256).toBe(xorshiftSha256(SEED, size));
    t0 = Date.now();
    const down = await download(f, MB, SEED);
    console.log(`${transport}: ${MB} MB down in ${Math.round((Date.now() - t0) / 1000)} s`);
    expect(down.bytes).toBe(size);
    expect(down.firstBad, 'a downloaded byte differs from what the app sent').toBe(-1);
    if (transport === 'relay') {
      const { lost } = await watched(page);
      expect(lost, 'the connection lasts through both').toEqual([]);
      expect(rate, 'the watch saw the upload').toBeGreaterThan(100_000);
      // Packet headers and acks add 5 to 10 % to what is paced.
      expect(rate, 'the upload is paced').toBeLessThan(RELAY_RATE * 1.15);
    }
    await page.goto(`${D}/machines/${app.machine}`);
    await deleteApp(page, app);
    await expect(openButton(page, app)).toHaveCount(0, { timeout: 30_000 });
  });
}
