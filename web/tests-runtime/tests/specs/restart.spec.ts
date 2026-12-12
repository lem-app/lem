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

// The ICE restart, browser half (ADR-0017; runtime/connection.ts step 17,
// lem-frame.js restart): a connection whose signaling socket closed is
// taken back on the same peer connection, its terminal intact, and
// anything that refuses or stalls falls back to today's new connection.
// The fakes cut no path: a restart over a path that never died is still a
// full round (new ICE credentials, the round trip), which is what the state
// machine sees. The fake host's alpha speaks control version 5, beta does
// not (an engine from before the restart, as v0.1.10).

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import {
  HOST_API,
  RES,
  SECURE,
  activateFrame,
  cpState,
  dropSignaling,
  hostLog,
  open,
  relayOnly,
  resourceFrame,
  setHooks,
  signIn,
  tab,
  workspace,
  since,
  type Res,
} from '../lib/rt.ts';

test.beforeEach(async ({ context }) => {
  // In every frame: which peer connection each setRemoteDescription went
  // to, and every restart message the frame was posted.
  await context.addInitScript(() => {
    const w = window as unknown as { __srd: { pc: number; type: string }[]; __restarts: number };
    w.__srd = [];
    w.__restarts = 0;
    let n = 0;
    const ids = new WeakMap<object, number>();
    const proto = RTCPeerConnection.prototype as unknown as { setRemoteDescription: (d: RTCSessionDescriptionInit) => Promise<void> };
    const orig = proto.setRemoteDescription;
    proto.setRemoteDescription = function (this: RTCPeerConnection, d: RTCSessionDescriptionInit) {
      if (!ids.has(this)) ids.set(this, ++n);
      w.__srd.push({ pc: ids.get(this) ?? 0, type: d.type ?? '' });
      return orig.call(this, d);
    };
    window.addEventListener('message', (e: MessageEvent) => {
      const d = e.data as { t?: unknown } | null;
      if (d !== null && typeof d === 'object' && d.t === 'restart') w.__restarts++;
    });
  });
});

const hostApi = async (q: string) => expect((await fetch(`${HOST_API}/restart?${q}`)).status).toBe(204);

/** The connections made for r since this test began (the fakes outlive a
 * test: a box runs several). */
let began = 0;
test.beforeEach(() => {
  began = Date.now();
});
const made = async (r: Res) => since((await cpState()).connections, began).filter((c) => c.resource === r.id);

/** The frame's setRemoteDescription calls, by peer connection. */
const srd = (f: Frame) => f.evaluate(() => (window as unknown as { __srd: { pc: number; type: string }[] }).__srd);

async function shell(page: Page, r: Res = RES.termA): Promise<Frame> {
  await signIn(page);
  await open(page, r);
  const f = await resourceFrame(page, r);
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await page.keyboard.type('echo marker-before\r');
  await expect(f.locator('.lem-test-rows')).toContainText('marker-before');
  return f;
}

/** The host's restart phases for cid. */
const phases = async (cid: string) => (await hostLog('restarts')).filter((l) => l.cid === cid).map((l) => String(l.phase));

test('signaling lost and back: the same connection is taken back, the terminal keeps its screen and takes keys', async ({ page }) => {
  const f = await shell(page);
  const [first] = await made(RES.termA);
  if (first === undefined) throw new Error('no connection');
  const before = await srd(f);
  await dropSignaling();
  // Typed while the connection is being taken back: carried by the same
  // association, not lost.
  await page.keyboard.type('echo typed-during\r');
  await expect.poll(() => phases(first.cid), { timeout: 20_000 }).toEqual(['offer', 'answer', 'established']);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open');
  await expect(workspace(page).getByRole('button', { name: 'Connection: shell', exact: true })).toContainText('Connected');
  // No new permit, the same peer connection given the restart's offer.
  expect(await made(RES.termA)).toHaveLength(1);
  const after = await srd(f);
  expect(after.length).toBe(before.length + 1);
  expect(after.at(-1)).toEqual({ pc: before.at(-1)?.pc, type: 'offer' });
  // The screen as it was, and the keys still go to the same shell.
  await expect(f.locator('.lem-test-rows')).toContainText('marker-before');
  await expect(f.locator('.lem-test-rows')).toContainText('typed-during');
  await page.keyboard.type('echo marker-after\r');
  await expect(f.locator('.lem-test-rows')).toContainText('marker-after');
  const restarts = (await cpState()).restarts.filter((x) => x.cid === first.cid);
  expect(restarts.map((x) => x.outcome)).toEqual(['restarting']);
});

test("the host's word (connection.disconnected) asks for a restart on the socket it has", async ({ page }) => {
  const f = await shell(page);
  const [first] = await made(RES.termA);
  if (first === undefined) throw new Error('no connection');
  await hostApi('do=disconnected');
  await expect.poll(() => phases(first.cid), { timeout: 20_000 }).toEqual(['offer', 'answer', 'established']);
  expect(await made(RES.termA)).toHaveLength(1);
  await page.keyboard.type('echo marker-after\r');
  await expect(f.locator('.lem-test-rows')).toContainText('marker-after');
});

test('a refused restart falls back to one new connection, naming the old one; never asked again', async ({ page }) => {
  await shell(page);
  await setHooks(page, ['restart-refuse']);
  try {
    const [first] = await made(RES.termA);
    if (first === undefined) throw new Error('no connection');
    await dropSignaling();
    await expect.poll(async () => (await made(RES.termA)).length, { timeout: 20_000 }).toBe(2);
    const [, second] = await made(RES.termA);
    expect(second?.replaces).toBe(first.cid);
    await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
    await page.waitForTimeout(2000);
    const asked = (await cpState()).restarts.filter((x) => x.cid === first.cid);
    expect(asked.map((x) => x.outcome)).toEqual(['refused']);
    expect(await made(RES.termA)).toHaveLength(2);
  } finally {
    await setHooks(page, []);
  }
});

test('an engine from before the restart (beta, as v0.1.10): refused, and one new connection to the same shell', async ({ page }) => {
  const f = await shell(page, RES.termB);
  const [first] = await made(RES.termB);
  if (first === undefined) throw new Error('no connection');
  await dropSignaling();
  await expect.poll(async () => (await made(RES.termB)).length, { timeout: 20_000 }).toBe(2);
  const asked = (await cpState()).restarts.filter((x) => x.cid === first.cid);
  expect(asked).toEqual([expect.objectContaining({ outcome: 'refused', why: 'engine below version 5' })]);
  expect((await made(RES.termB))[1]?.replaces).toBe(first.cid);
  await expect(tab(page, RES.termB)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await page.keyboard.type('echo marker-after\r');
  await expect(f.locator('.lem-test-rows')).toContainText('marker-after');
});

test('a restart taken but never established: Reconnecting… while it may, then one new connection', async ({ page }) => {
  await shell(page);
  await hostApi('pong=ignore');
  try {
    const [first] = await made(RES.termA);
    if (first === undefined) throw new Error('no connection');
    const t0 = Date.now();
    await dropSignaling();
    const chip = workspace(page).getByRole('button', { name: 'Connection: shell', exact: true });
    await expect(chip).toContainText('Reconnecting…', { timeout: 10_000 });
    await expect.poll(() => phases(first.cid), { timeout: 20_000 }).toContain('pong-ignored');
    await expect.poll(async () => (await made(RES.termA)).length, { timeout: 30_000 }).toBe(2);
    // Within the deadlines (ADR-0017 §2: 4 s + 10 s, and the socket's reopen).
    expect(Date.now() - t0).toBeLessThan(26_000);
    expect((await made(RES.termA))[1]?.replaces).toBe(first.cid);
    await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
    await expect(chip).not.toContainText('Reconnecting');
  } finally {
    await hostApi('pong=take');
  }
});

test('[secure] R1: a restart offer naming another certificate, even signed by the host key, never reaches the frame', async ({ page }) => {
  const f = await shell(page);
  await hostApi('offer=other-fp');
  try {
    const [first] = await made(RES.termA);
    if (first === undefined) throw new Error('no connection');
    await dropSignaling();
    await expect.poll(async () => (await made(RES.termA)).length, { timeout: 20_000 }).toBe(2);
    expect(await f.evaluate(() => (window as unknown as { __restarts: number }).__restarts), `${SECURE} the frame was posted the restart`).toBe(0);
    expect(await phases(first.cid), `${SECURE} the restart was answered`).toEqual(['offer']);
    const errors = (await cpState()).client_errors.filter((e) => e.cid === first.cid);
    expect(errors, `${SECURE} no client_error`).toEqual([expect.objectContaining({ code: 'host_identity_check_failed' })]);
    // A fresh connection instead: a new certificate, a new permit.
    const [, second] = await made(RES.termA);
    expect(second?.replaces).toBe(first.cid);
    expect(second?.fp_b).not.toBe(first.fp_b);
    await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  } finally {
    await hostApi('offer=same');
  }
});

test('[secure] R1: signaling swaps fp_H in a restart offer: refused, a fresh connection instead', async ({ page }) => {
  const f = await shell(page);
  await setHooks(page, ['swap-fp-h-restart']);
  try {
    const [first] = await made(RES.termA);
    if (first === undefined) throw new Error('no connection');
    await dropSignaling();
    await expect.poll(async () => (await made(RES.termA)).length, { timeout: 20_000 }).toBe(2);
    expect(await f.evaluate(() => (window as unknown as { __restarts: number }).__restarts), `${SECURE} the frame was posted the restart`).toBe(0);
    const errors = (await cpState()).client_errors.filter((e) => e.cid === first.cid);
    expect(errors, SECURE).toEqual([expect.objectContaining({ code: 'host_identity_check_failed' })]);
  } finally {
    await setHooks(page, []);
  }
});

test('[secure] R8: relay only stays relay only across a restart', async ({ page }) => {
  const f = await shell(page);
  await relayOnly(page, RES.termA);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  const relayed = (await made(RES.termA)).at(-1);
  if (relayed === undefined || relayed.transport !== 'relay') throw new Error('no relay-only connection');
  const t0 = Date.now();
  await dropSignaling();
  await expect.poll(() => phases(relayed.cid), { timeout: 20_000 }).toEqual(['offer', 'answer', 'established']);
  expect((await made(RES.termA)).length, 'no new connection').toBe(2);
  const sent = (await hostLog('browser-candidates')).filter((l) => l.cid === relayed.cid && l.at >= t0);
  expect(sent.length, 'the restart gathered candidates').toBeGreaterThan(0);
  for (const c of sent) expect(String(c.candidate), `${SECURE} a non-relay candidate left the frame`).toMatch(/ typ relay( |$)/);
  await expect(workspace(page).getByRole('button', { name: 'Connection: shell', exact: true })).toContainText('relay only');
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await page.keyboard.type('echo marker-after\r');
  await expect(f.locator('.lem-test-rows')).toContainText('marker-after');
});
