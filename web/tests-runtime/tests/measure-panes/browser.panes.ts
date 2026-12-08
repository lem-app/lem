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

// ADR-0015 step 0, browser limits against the fixture (fixture.ts):
//   M-12  alert, confirm, prompt and a full-screen request from a cross-site
//         frame with today's sandbox and allow strings, with and without
//         the frame's transient activation, and the app sandbox without
//         allow-modals as the control;
//   M-2   RTCPeerConnections per document and per process before one is
//         refused;
//   M-8   WebGL contexts per frame and per process before one is lost (a
//         note: no GPU renderer exists).

import { test, type BrowserContext, type Frame, type Page } from '@playwright/test';
import { at, dUrl, startFixture, type DConfig } from './fixture.ts';
import { fxCmd, fxDid, fxLog, fxNow, pidOf, record, sleep } from './lib.ts';

test.beforeAll(async () => {
  await startFixture();
});

async function load(context: BrowserContext, c: DConfig): Promise<Page> {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto(dUrl(c));
  const end = Date.now() + 15_000;
  while ((await fxLog(page)).filter((l) => l.ev === 'loaded').length < c.frames.length) {
    if (Date.now() > end) throw new Error('frames did not load');
    await sleep(50);
  }
  await sleep(300);
  return page;
}

const strip = (d: Record<string, unknown>) => {
  const { t: _t, ev: _e, __fx: _f, name: _n, ft: _ft, origin: _o, from: _fr, before: _b, after: _a, ...rest } = d;
  void _t; void _e; void _f; void _n; void _ft; void _o; void _fr; void _b; void _a;
  return rest;
};

test('M-12 dialogs from a cross-site frame', async ({ context }) => {
  const c: DConfig = {
    frames: [
      { name: 'app', host: 'dlg-app', kind: 'app' },
      { name: 'term', host: 'dlg-term', kind: 'term' },
      { name: 'nomodals', host: 'dlg-nomodals', kind: 'app-nomodals' },
    ],
  };
  const out: Record<string, unknown>[] = [];
  for (const [i, f] of c.frames.entries()) {
    for (const what of ['alert', 'confirm', 'prompt'] as const) {
      for (const activation of ['none', 'transient'] as const) {
        const page = await load(context, c);
        const seen: Record<string, unknown>[] = [];
        page.on('dialog', (d) => {
          seen.push({ type: d.type(), message: d.message(), defaultValue: d.defaultValue() });
          void (d.type() === 'prompt' ? d.accept('typed') : d.accept());
        });
        if (activation === 'transient') {
          const p = at(i, 'pad');
          await page.mouse.click(p.x, p.y);
        }
        const t = await fxNow(page);
        await fxCmd(page, f.name, { do: what });
        const did = await fxDid(page, f.name, what, t);
        out.push({ frame: f.name, sandbox: f.kind, dialog: what, activation, shown: seen, frameSaw: strip(did) });
        await page.close();
      }
    }
  }
  record('M-12 dialogs', out);
});

test('M-12 full screen from a cross-site frame', async ({ context }) => {
  const c: DConfig = {
    frames: [
      { name: 'app', host: 'fs-app', kind: 'app' },
      { name: 'term', host: 'fs-term', kind: 'term' },
    ],
  };
  const out: Record<string, unknown>[] = [];
  for (const [i, f] of c.frames.entries()) {
    for (const activation of ['none', 'click'] as const) {
      const page = await load(context, c);
      const t = await fxNow(page);
      if (activation === 'click') {
        // The frame's own button, whose click handler asks.
        const p = at(i, 'fs');
        await page.mouse.click(p.x, p.y);
      } else {
        await fxCmd(page, f.name, { do: 'fullscreen' });
      }
      const did = await fxDid(page, f.name, 'fullscreen', t);
      await sleep(300);
      const dSaw = (await fxLog(page)).filter((l) => l.t >= t && l.ev.startsWith('d-fullscreen')).map((l) => ({ ev: l.ev, el: l['el'] }));
      out.push({ frame: f.name, allow: f.kind === 'app' ? 'fullscreen' : 'none', activation, frameSaw: strip(did), dSaw });
      await fxCmd(page, f.name, { do: 'exitfs' });
      await sleep(300);
      await page.close();
    }
  }
  record('M-12 full screen', out);
});

const frameOf = (page: Page, name: string): Frame => {
  const f = page.frames().find((x) => x.url().includes(`/f?name=${name}`));
  if (!f) throw new Error(`no frame ${name}`);
  return f;
};

test('M-2 peer connections per document and per process', async ({ context }) => {
  test.setTimeout(600_000);
  const c: DConfig = {
    frames: [
      { name: 'a1', host: 'pc-a', kind: 'app' },
      { name: 'a2', host: 'pc-a', kind: 'app' },
      { name: 'b', host: 'pc-b', kind: 'app' },
    ],
  };
  const page = await load(context, c);
  const pids: Record<string, number | null> = {};
  for (const n of ['a1', 'a2', 'b']) pids[n] = await pidOf((code) => frameOf(page, n).evaluate(code));
  pids['D'] = await pidOf((code) => page.evaluate(code));
  const steps: Record<string, unknown>[] = [];
  for (const n of ['a1', 'a2', 'b']) {
    const t = await fxNow(page);
    await fxCmd(page, n, { do: 'pc', n: 600 });
    steps.push({ frame: n, ...strip(await fxDid(page, n, 'pc', t, 300_000)) });
  }
  const inD = await page.evaluate(async () => {
    const list: RTCPeerConnection[] = [];
    let err: string | null = null;
    try {
      for (let i = 0; i < 600; i++) {
        const pc = new RTCPeerConnection();
        pc.createDataChannel('x');
        list.push(pc);
      }
    } catch (e) {
      err = `${(e as Error).name}: ${(e as Error).message}`;
    }
    const made = list.length;
    for (const pc of list) pc.close();
    return { made, err };
  });
  steps.push({ frame: 'D (top document)', ...inD });
  // Closed ones: do they still count?
  for (const n of ['a1', 'a2', 'b']) await fxCmd(page, n, { do: 'pcclose' });
  await sleep(1000);
  const t1 = await fxNow(page);
  await fxCmd(page, 'a1', { do: 'pc', n: 10 });
  const afterClose = strip(await fxDid(page, 'a1', 'pc', t1));
  await page.close();
  // With an offer and ICE gathering each (what a live connection does
  // first), in one frame of a fresh page.
  const fresh = await load(context, { frames: [{ name: 'o', host: 'pc-o', kind: 'app' }] });
  const t = await fxNow(fresh);
  await fxCmd(fresh, 'o', { do: 'pc', n: 520, offer: true });
  const offered = strip(await fxDid(fresh, 'o', 'pc', t, 300_000));
  await fxCmd(fresh, 'o', { do: 'pcclose' });
  record('M-2 peer connections', { pids, heldInOrder: steps, tenMoreAfterClosingAll: afterClose, withOffers: offered });
  await fresh.close();
});

test('M-8 WebGL contexts (note only)', async ({ context }) => {
  const c: DConfig = {
    frames: [
      { name: 'a', host: 'gl-a', kind: 'app' },
      { name: 'b', host: 'gl-b', kind: 'app' },
    ],
  };
  const page = await load(context, c);
  const out: Record<string, unknown>[] = [];
  for (const n of ['a', 'b']) {
    const t = await fxNow(page);
    await fxCmd(page, n, { do: 'webgl', n: 40 });
    out.push({ frame: n, ...strip(await fxDid(page, n, 'webgl', t)) });
  }
  // What frame a saw by the time b made its own (lost after b's?).
  const t = await fxNow(page);
  await fxCmd(page, 'a', { do: 'webgl', n: 0 });
  out.push({ frame: 'a, after b', ...strip(await fxDid(page, 'a', 'webgl', t)) });
  record('M-8 WebGL contexts', out);
  await page.close();
});
