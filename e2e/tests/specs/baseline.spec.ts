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

// Baseline behaviour: what must work today and keep working through the
// hardening. Terminals on both machines, a proxied app (cookies, WebSocket,
// SSE, large transfers), over the direct path and with relay forced.

import { expect, test } from '../lib/fixtures.ts';
import { login, me, terminalRoundTrip, wsEcho } from '../lib/app.ts';
import { openApp, openShell, selectedPath } from '../lib/browser.ts';
import { listener } from '../lib/topology.ts';
import { xorshiftSha256 } from '../lib/xorshift.ts';

const MB = 100;
const SEED = 20261127;

test.describe('baseline', () => {
  for (const name of ['agent-a-shell', 'agent-b-shell'] as const) {
    test(`terminal on ${name}: echo round trip and resize`, async ({ page }) => {
      const frame = await openShell(page, listener(name));
      const r = await terminalRoundTrip(frame);
      expect(r.echo, `command output never came back; tail: ${r.tail}`).toBe(true);
      expect(r.resize, `stty size did not report 41 123; tail: ${r.tail}`).toBe(true);
    });
  }

  test('app: loads, and a cookie login persists across a reload', async ({ page, browserName }) => {
    // Firefox: the second peer connection a reloaded (or re-opened) device
    // tab makes gathers no local candidates and fails ICE at once, so the
    // app never comes back. Not yet known whether that is the runtime or
    // headless Firefox under Playwright (whose page.reload() also trips an
    // assertion in its Firefox driver here). Tracked in e2e/README.md.
    test.fixme(browserName === 'firefox', 'second connection in a Firefox tab fails ICE (see e2e/README.md)');
    let frame = await openApp(page, listener('agent-a-app'));
    expect(await me(frame)).toEqual({ auth: false });
    expect(await login(frame)).toBe(true);
    expect(await me(frame)).toMatchObject({ auth: true });
    await page.reload({ waitUntil: 'load' });
    frame = await openApp(page, listener('agent-a-app'));
    expect(await me(frame)).toMatchObject({ auth: true });
  });

  test('app: WebSocket echo', async ({ page }) => {
    const frame = await openApp(page, listener('agent-b-app'));
    const r = await wsEcho(frame);
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
  });

  test('app: SSE stream runs past 60 s', async ({ page }) => {
    test.setTimeout(150_000);
    const frame = await openApp(page, listener('agent-a-app'));
    const r = await frame.evaluate(
      (secs: number) =>
        new Promise<{ ticks: number; last: string | null; elapsed: number }>((resolve) => {
          const t0 = performance.now();
          let ticks = 0;
          let last: string | null = null;
          const es = new EventSource('/sse');
          es.onmessage = (ev) => {
            ticks++;
            last = String(ev.data);
          };
          setTimeout(() => {
            es.close();
            resolve({ ticks, last, elapsed: (performance.now() - t0) / 1000 });
          }, secs * 1000);
        }),
      65,
    );
    expect(r.elapsed).toBeGreaterThanOrEqual(65);
    expect(r.ticks, JSON.stringify(r)).toBeGreaterThanOrEqual(60);
    expect(r.last).toMatch(/^tick (6\d|7\d)$/);
  });

  test(`app: ${MB} MB upload and download, byte-exact`, async ({ page }) => {
    test.setTimeout(150_000);
    const frame = await openApp(page, listener('agent-b-app'));
    const size = MB * 1024 * 1024;

    const up = await frame.evaluate(
      async ({ size, seed }: { size: number; seed: number }) => {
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
        return (await r.json()) as { bytes: number; sha256: string; first_bad: number };
      },
      { size, seed: SEED },
    );
    expect(up.bytes).toBe(size);
    expect(up.first_bad, 'the app saw a byte that differs from what was sent').toBe(-1);
    expect(up.sha256).toBe(xorshiftSha256(SEED, size));

    const down = await frame.evaluate(
      async ({ mb, seed }: { mb: number; seed: number }) => {
        const r = await fetch(`/download?mb=${mb}&seed=${seed}`, { cache: 'no-store' });
        if (r.body === null) return { bytes: 0, firstBad: -2 };
        const reader = r.body.getReader();
        let x = seed >>> 0;
        let word = 0;
        let wordPos = 4;
        let bytes = 0;
        let firstBad = -1;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          for (let i = 0; i < value.length; i++) {
            if (wordPos === 4) {
              x ^= x << 13;
              x >>>= 0;
              x ^= x >>> 17;
              x ^= x << 5;
              x >>>= 0;
              word = x;
              wordPos = 0;
            }
            const want = (word >>> (8 * wordPos)) & 0xff;
            wordPos++;
            if (firstBad < 0 && value[i] !== want) firstBad = bytes + i;
          }
          bytes += value.length;
        }
        return { bytes, firstBad };
      },
      { mb: MB, seed: SEED },
    );
    expect(down.bytes).toBe(size);
    expect(down.firstBad, 'a downloaded byte differs from what the app sent').toBe(-1);
  });

  test('direct path: the selected candidate pair is not TURN', async ({ page }) => {
    await openApp(page, listener('agent-a-app'));
    const p = await selectedPath(page);
    expect(p.localType, JSON.stringify(p)).not.toBeNull();
    expect(p.localType, JSON.stringify(p)).not.toBe('relay');
    expect(p.remoteType, JSON.stringify(p)).not.toBe('relay');
  });
});

test.describe('baseline relay', () => {
  test('relay forced: the selected pair is TURN, and the terminal works', async ({ page }) => {
    const frame = await openShell(page, listener('agent-b-shell'), { relay: true });
    const p = await selectedPath(page);
    expect(p.localType, JSON.stringify(p)).toBe('relay');
    const r = await terminalRoundTrip(frame);
    expect(r.echo, `tail: ${r.tail}`).toBe(true);
    expect(r.resize, `tail: ${r.tail}`).toBe(true);
  });

  test('relay forced: app loads, cookie login and WebSocket echo work', async ({ page }) => {
    const frame = await openApp(page, listener('agent-a-app'), { relay: true });
    const p = await selectedPath(page);
    expect(p.localType, JSON.stringify(p)).toBe('relay');
    expect(await login(frame)).toBe(true);
    expect(await me(frame)).toMatchObject({ auth: true });
    const r = await wsEcho(frame);
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
  });
});
