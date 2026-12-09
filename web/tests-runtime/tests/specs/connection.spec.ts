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

// ADR-0002 §9 browser half with a signaling-only attacker (the fake CP's
// hooks), and ADR-0003 O-17.

import { expect, test } from '../lib/fixtures.ts';
import { RES, SECURE, cpState, open, resourceFrame, setHooks, signIn, tab } from '../lib/rt.ts';

test.beforeEach(async ({ context }) => {
  // Counts setRemoteDescription in every frame, before any frame script.
  await context.addInitScript(() => {
    const w = window as unknown as { __srd: number };
    w.__srd = 0;
    const proto = RTCPeerConnection.prototype as unknown as { setRemoteDescription: (d: RTCSessionDescriptionInit) => Promise<void> };
    const orig = proto.setRemoteDescription;
    proto.setRemoteDescription = function (this: RTCPeerConnection, d: RTCSessionDescriptionInit) {
      w.__srd++;
      return orig.call(this, d);
    };
  });
});

test('N-19: signaling substitutes fp_H: refused before setRemoteDescription, client_error reported', async ({ page }) => {
  await signIn(page);
  await setHooks(page, ['swap-fp-h']);
  await open(page, RES.termA, { expectOpen: false });
  await expect(tab(page, RES.termA), SECURE).toHaveAttribute('data-status', 'identity_failed');
  const f = await resourceFrame(page, RES.termA);
  expect(await f.evaluate(() => (window as unknown as { __srd: number }).__srd), `${SECURE} setRemoteDescription ran`).toBe(0);
  const cid = (await cpState()).connections.filter((c) => c.resource === RES.termA.id).at(-1)?.cid;
  expect((await cpState()).client_errors).toContainEqual(expect.objectContaining({ cid, code: 'host_identity_check_failed' }));
});

test('O-17: host closes arriving again and again reconnect at most 3 times', async ({ page }) => {
  await signIn(page);
  await setHooks(page, ['closed-storm']);
  const before = (await cpState()).connections.filter((c) => c.resource === RES.termB.id).length;
  await open(page, RES.termB, { expectOpen: false });
  const made = async () => (await cpState()).connections.filter((c) => c.resource === RES.termB.id).length - before;
  await expect.poll(made, { timeout: 30_000 }).toBeGreaterThanOrEqual(4);
  // The cap's own word: set at the refused attempt, which then returns
  // (connection.ts). Without a cap the storm goes on and it never comes.
  await expect(tab(page, RES.termB), `${SECURE} the reconnect cap never held`).toHaveAttribute('data-status', 'limited', { timeout: 20_000 });
  // Then a few more storm cycles (one is under a second here), were anything
  // still reconnecting.
  await page.waitForTimeout(3000);
  expect(await made(), `${SECURE} connections made`).toBe(4);
  await expect(tab(page, RES.termB)).toHaveAttribute('data-status', 'limited');
});

test('O-17: a frame that closes its own connection causes no reconnect', async ({ page }) => {
  await signIn(page);
  await open(page, RES.termA);
  const before = (await cpState()).connections.length;
  const f = await resourceFrame(page, RES.termA);
  const cid = (await cpState()).connections.filter((c) => c.resource === RES.termA.id).at(-1)?.cid;
  // As hostile frame script: say the connection closed, then failed.
  await f.evaluate((c) => {
    window.parent.postMessage({ v: 1, t: 'state', cid: c, s: 'closed' }, 'https://app.lem.test');
    window.parent.postMessage({ v: 1, t: 'state', cid: c, s: 'failed' }, 'https://app.lem.test');
  }, cid);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'failed');
  await page.waitForTimeout(3000);
  expect((await cpState()).connections.length, `${SECURE} a frame message caused a permit request`).toBe(before);
});
