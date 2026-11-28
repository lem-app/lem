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

// ADR-0003 §5: forged and foreign-origin messages (O-02, O-04, O-05, O-06).

import { expect, test, type Frame, type Page } from '@playwright/test';
import { RES, SECURE, U1, contentFrame, cpState, hostLog, open, originOf, resourceFrame, signIn } from '../lib/rt.ts';

const FORGED = 'Zm9yZ2VkZm9yZ2VkZm9yZ2VkZm9yZ2VkZm9yZ2VkZmA';

/** Makes the frame's next certificate slow, so D is awaiting fp for a while. */
async function slowCertificate(f: Frame): Promise<void> {
  await f.evaluate(() => {
    const orig = RTCPeerConnection.generateCertificate.bind(RTCPeerConnection);
    RTCPeerConnection.generateCertificate = async (k: AlgorithmIdentifier) => {
      await new Promise((r) => setTimeout(r, 4000));
      return orig(k);
    };
  });
}

async function forgedPermitRequests(): Promise<number> {
  return (await cpState()).connections.filter((c) => c.fp_b === FORGED).length;
}

async function reconnect(page: Page): Promise<void> {
  await page.getByRole('button', { name: /^Reconnect/ }).click();
}

/** A frame D did not make, on A1's origin, as a D hook: what it answers. */
async function hookFrame(page: Page, origin: string, msgs: unknown[], withPort = false): Promise<string[]> {
  return page.evaluate(
    async ({ origin, msgs, withPort }) => {
      const f = document.createElement('iframe');
      f.setAttribute('sandbox', 'allow-scripts allow-same-origin');
      f.src = `${origin}/__bb/start`;
      document.body.appendChild(f);
      const seen: string[] = [];
      window.addEventListener('message', (e) => {
        if (e.source === f.contentWindow) seen.push(String((e.data as { t?: string })?.t));
      });
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 100 && !seen.includes('ready'); i++) await wait(100);
      for (const m of msgs) {
        if (withPort) f.contentWindow?.postMessage(m, origin, [new MessageChannel().port1]);
        else f.contentWindow?.postMessage(m, origin);
        await wait(300);
      }
      f.contentWindow?.postMessage({ v: 1, t: 'prepare' }, origin);
      await wait(3000);
      f.remove();
      return seen;
    },
    { origin, msgs, withPort },
  );
}

const initFor = (r: typeof RES.a1 | typeof RES.a2) => ({
  v: 1,
  t: 'init',
  kind: 'app',
  user_id: U1,
  machine_id: r.machine,
  resource_id: r.id,
  upstream: { port: 8080, family: 'v4' },
});

test('O-02: an init for another resource leaves the frame inert; the right one gets an fp', async ({ page }) => {
  await signIn(page);
  const a1 = await originOf(RES.a1);
  expect(await hookFrame(page, a1, [initFor(RES.a2)]), `${SECURE} init for A2 at A1's host`).not.toContain('fp');
  expect(await hookFrame(page, a1, [initFor(RES.a1)]), 'precondition: the right init works').toContain('fp');
});

test('O-06: init with an unknown key, an own __proto__, or a transferred port is dropped', async ({ page }) => {
  await signIn(page);
  const a1 = await originOf(RES.a1);
  const good = initFor(RES.a1);
  expect(await hookFrame(page, a1, [{ ...good, extra: 1 }]), `${SECURE} unknown key`).not.toContain('fp');
  expect(await hookFrame(page, a1, [{ ...good, user_id: 5 }]), `${SECURE} wrong type`).not.toContain('fp');
  // An own __proto__ does not survive postMessage's structured clone (Chromium,
  // measured here), so it cannot reach the frame this way; lem-frame.test.mjs
  // and the wire vectors check the refusal on the parsed value.
  expect(await hookFrame(page, a1, [good], true), `${SECURE} transferred port`).not.toContain('fp');
});

test('O-04: F->D messages from app content (right origin, wrong source) change nothing', async ({ page }) => {
  await signIn(page);
  await open(page, RES.a1);
  const content = await contentFrame(page, RES.a1);
  await slowCertificate(await resourceFrame(page, RES.a1));
  await content.evaluate((fp) => {
    const msgs = [{ v: 1, t: 'fp', fp_b: fp }, { v: 1, t: 'ready', build: '000000000000' }];
    setInterval(() => msgs.forEach((m) => top?.postMessage(m, '*')), 50);
  }, FORGED);
  await reconnect(page);
  await page.waitForTimeout(5000);
  expect(await forgedPermitRequests(), `${SECURE} no permit for a forged fp`).toBe(0);
});

test('O-04: F->D messages from a frame navigated to a foreign origin (right source, wrong origin) change nothing', async ({ page }) => {
  await signIn(page);
  await open(page, RES.a1);
  const a1 = await originOf(RES.a1);
  // The D hook: its own A1 frame now shows a foreign page.
  await page.evaluate((origin) => {
    const f = [...document.querySelectorAll('iframe')].find((x) => x.src.startsWith(origin));
    if (!f) throw new Error('no A1 frame');
    f.src = 'https://evil.u.lem.test/forge-dash.html';
  }, a1);
  await expect.poll(() => page.frames().some((f) => f.url().startsWith('https://evil.u.lem.test/'))).toBe(true);
  await reconnect(page);
  await page.waitForTimeout(4000);
  expect(await forgedPermitRequests(), `${SECURE} no permit for a forged fp`).toBe(0);
});

test('O-04: F->D messages from a popup the content opened change nothing', async ({ page, context }) => {
  await signIn(page);
  await open(page, RES.a1);
  const content = await contentFrame(page, RES.a1);
  await slowCertificate(await resourceFrame(page, RES.a1));
  const popup = context.waitForEvent('page');
  await content.evaluate(() => {
    // The native open of a fresh same-origin frame: the shim's would drop the opener.
    const i = document.createElement('iframe');
    document.body.appendChild(i);
    i.contentWindow?.open('https://evil.test/forge-dash.html');
  });
  await (await popup).waitForLoadState();
  await reconnect(page);
  await page.waitForTimeout(5000);
  expect(await forgedPermitRequests(), `${SECURE} no permit for a forged fp`).toBe(0);
});

test('O-05: a foreign popup holding opener cannot open a stream through the connection frame', async ({ page, context }) => {
  await signIn(page);
  await open(page, RES.a1);
  const content = await contentFrame(page, RES.a1);
  const t0 = Date.now();
  const popup = context.waitForEvent('page');
  await content.evaluate(() => {
    const i = document.createElement('iframe');
    document.body.appendChild(i);
    i.contentWindow?.open('https://evil.test/forge-ws.html');
  });
  await (await popup).waitForLoadState();
  await page.waitForTimeout(3000);
  const evil = (await hostLog('syn')).filter((l) => l.at >= t0 && l.pathname === '/evil-ws');
  expect(evil, `${SECURE} the ws_open was heard`).toEqual([]);
});

test('O-04: F->D messages from another app (wrong source, wrong origin) change nothing', async ({ page }) => {
  await signIn(page);
  await open(page, RES.a2);
  const a2 = await contentFrame(page, RES.a2);
  await open(page, RES.a1);
  await slowCertificate(await resourceFrame(page, RES.a1));
  await a2.evaluate((fp) => {
    const msgs = [{ v: 1, t: 'fp', fp_b: fp }, { v: 1, t: 'ready', build: '000000000000' }];
    setInterval(() => msgs.forEach((m) => window.top?.postMessage(m, '*')), 50);
  }, FORGED);
  await reconnect(page);
  await page.waitForTimeout(5000);
  expect(await forgedPermitRequests(), `${SECURE} no permit for a forged fp`).toBe(0);
});

test('O-05: another app cannot open a stream through A1 connection frame (defect 5)', async ({ page }) => {
  await signIn(page);
  await open(page, RES.a1);
  await open(page, RES.a2);
  const a2 = await contentFrame(page, RES.a2);
  const t0 = Date.now();
  // A2's script reaches every frame of the dashboard tab, A1's connection
  // frame among them: wrong source, wrong origin.
  await a2.evaluate(() => {
    let n = 0;
    setInterval(() => {
      const t = window.top;
      if (!t) return;
      for (let i = 0; i < t.frames.length; i++) {
        t.frames[i]?.postMessage({ type: 'ws_open', openId: 9000 + n++, pathname: '/evil-ws', protocols: [] }, '*');
      }
    }, 100);
  });
  await page.waitForTimeout(3000);
  // A2's own connection frame does take its own content's ws_open (ADR-0003 §7):
  // only a SYN on A1's connection would be the defect.
  const evil = (await hostLog('syn')).filter((l) => l.at >= t0 && l.pathname === '/evil-ws' && l.resource === RES.a1.id);
  expect(evil, `${SECURE} A1's connection frame heard A2's ws_open`).toEqual([]);
});
