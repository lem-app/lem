// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { expect, test } from '../lib/fixtures.ts';
import { RES, cpState, hostLog, open, resourceFrame, setHooks, signIn, since, tab } from '../lib/rt.ts';

test.beforeEach(async ({ context }) => {
  // Before any frame script runs.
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

test('signaling substitutes fp_H: refused before setRemoteDescription, client_error reported', async ({ page }) => {
  await signIn(page);
  await setHooks(page, ['swap-fp-h']);
  await open(page, RES.termA, { expectOpen: false });
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'identity_failed');
  const f = await resourceFrame(page, RES.termA);
  expect(await f.evaluate(() => (window as unknown as { __srd: number }).__srd), 'setRemoteDescription ran').toBe(0);
  const cid = (await cpState()).connections.filter((c) => c.resource === RES.termA.id).at(-1)?.cid;
  expect((await cpState()).client_errors).toContainEqual(expect.objectContaining({ cid, code: 'host_identity_check_failed' }));
});

test('host closes arriving again and again reconnect at most 3 times', async ({ page }) => {
  await signIn(page);
  await setHooks(page, ['closed-storm']);
  const before = (await cpState()).connections.filter((c) => c.resource === RES.termB.id).length;
  await open(page, RES.termB, { expectOpen: false });
  const made = async () => (await cpState()).connections.filter((c) => c.resource === RES.termB.id).length - before;
  await expect.poll(made, { timeout: 30_000 }).toBeGreaterThanOrEqual(4);
  // Without a cap the storm goes on and this status never comes.
  await expect(tab(page, RES.termB), 'the reconnect cap never held').toHaveAttribute('data-status', 'limited', { timeout: 20_000 });
  // A few more storm cycles, were anything still reconnecting.
  await page.waitForTimeout(3000);
  expect(await made(), 'connections made').toBe(4);
  await expect(tab(page, RES.termB)).toHaveAttribute('data-status', 'limited');
});

test('a frame that closes its own connection causes no reconnect', async ({ page }) => {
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
  expect((await cpState()).connections.length, 'a frame message caused a permit request').toBe(before);
});

// A data channel can stop being open with no close event yet, or ever: its first sign is then a
// send that fails. Stood in for here by the terminal's first stream SYN failing as a send on such
// a channel does, once, with the channel left as it is.
test('a terminal whose first send finds the channel not open ends as a closed connection does, and one reconnect shows the shell', async ({ page, context }) => {
  await context.addInitScript(() => {
    if (location.pathname !== '/__bb/term') return;
    const w = window as unknown as { __synFailed: number };
    w.__synFailed = 0;
    const proto = RTCDataChannel.prototype as unknown as { send: (d: ArrayBuffer) => void };
    const orig = proto.send;
    proto.send = function (this: RTCDataChannel, d: ArrayBuffer) {
      const v = new DataView(d);
      if (w.__synFailed === 0 && v.getUint32(0, true) !== 0 && (v.getUint16(4, true) & 1) !== 0) {
        w.__synFailed++;
        throw new DOMException("Failed to execute 'send' on 'RTCDataChannel': RTCDataChannel.readyState is not 'open'", 'InvalidStateError');
      }
      return orig.call(this, d);
    };
  });
  const t0 = Date.now();
  await signIn(page);
  await open(page, RES.termA, { expectOpen: false });
  const f = await resourceFrame(page, RES.termA);
  await expect.poll(() => f.evaluate(() => (window as unknown as { __synFailed: number }).__synFailed), { message: 'the stand-in never ran' }).toBe(1);
  const syns = async () => since(await hostLog('syn'), t0).filter((l) => l.resource === RES.termA.id).length;
  await expect.poll(syns, { message: 'no stream was opened after the failed send: the pane stays open and empty', timeout: 30_000 }).toBe(1);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  await expect(f.locator('.lem-test-rows')).toContainText('lem-rt shell');
  // The first connection and the one reconnect, and no more once the shell is there.
  await page.waitForTimeout(2000);
  expect(since((await cpState()).connections, t0).filter((c) => c.resource === RES.termA.id).length, 'connections asked for').toBe(2);
  expect(await syns(), 'streams opened').toBe(1);
});
