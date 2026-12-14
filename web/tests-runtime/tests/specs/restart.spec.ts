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

// The ICE restart, browser half (runtime/connection.ts, lem-frame.js
// restart): a connection whose signaling socket closed is
// taken back on the same peer connection, its terminal intact, and
// anything that refuses or stalls falls back to today's new connection.
// Most specs restart over a path that never died, which is still a full
// round (new ICE credentials, the round trip); the fake host's cut
// (fakehost/cut.go) kills its ICE sockets both ways, so a path truly dies
// and only the restart brings one back. The fake host's alpha speaks
// control version 5, beta does not (an engine from before the restart, as
// v0.1.10).

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import {
  HOST_API,
  RES,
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
  // Count from the connection the shell is on: on a loaded machine the first
  // 'auto' attempt can miss AUTO_FALLBACK_MS and be replaced by a relay-only
  // one before the shell is up, and the tests are about what happens to the
  // open one.
  const on = (await made(r)).at(-1);
  if (on === undefined) throw new Error('no connection');
  began = on.at;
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
    // Within the deadlines (4 s + 10 s, and the socket's reopen).
    expect(Date.now() - t0).toBeLessThan(26_000);
    expect((await made(RES.termA))[1]?.replaces).toBe(first.cid);
    await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
    await expect(chip).not.toContainText('Reconnecting');
  } finally {
    await hostApi('pong=take');
  }
});

test('a restart offer naming another certificate, even signed by the host key, never reaches the frame', async ({ page }) => {
  const f = await shell(page);
  await hostApi('offer=other-fp');
  try {
    const [first] = await made(RES.termA);
    if (first === undefined) throw new Error('no connection');
    await dropSignaling();
    await expect.poll(async () => (await made(RES.termA)).length, { timeout: 20_000 }).toBe(2);
    expect(await f.evaluate(() => (window as unknown as { __restarts: number }).__restarts), 'the frame was posted the restart').toBe(0);
    expect(await phases(first.cid), 'the restart was answered').toEqual(['offer']);
    const errors = (await cpState()).client_errors.filter((e) => e.cid === first.cid);
    expect(errors, 'no client_error').toEqual([expect.objectContaining({ code: 'host_identity_check_failed' })]);
    // A fresh connection instead: a new certificate, a new permit.
    const [, second] = await made(RES.termA);
    expect(second?.replaces).toBe(first.cid);
    expect(second?.fp_b).not.toBe(first.fp_b);
    await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  } finally {
    await hostApi('offer=same');
  }
});

test('signaling swaps fp_H in a restart offer: refused, a fresh connection instead', async ({ page }) => {
  const f = await shell(page);
  await setHooks(page, ['swap-fp-h-restart']);
  try {
    const [first] = await made(RES.termA);
    if (first === undefined) throw new Error('no connection');
    await dropSignaling();
    await expect.poll(async () => (await made(RES.termA)).length, { timeout: 20_000 }).toBe(2);
    expect(await f.evaluate(() => (window as unknown as { __restarts: number }).__restarts), 'the frame was posted the restart').toBe(0);
    const errors = (await cpState()).client_errors.filter((e) => e.cid === first.cid);
    expect(errors).toEqual([expect.objectContaining({ code: 'host_identity_check_failed' })]);
  } finally {
    await setHooks(page, []);
  }
});

/** A relay-only connection to termA, open. */
async function relayShell(page: Page): Promise<{ f: Frame; cid: string }> {
  const f = await shell(page);
  await relayOnly(page, RES.termA);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  const relayed = (await made(RES.termA)).at(-1);
  if (relayed === undefined || relayed.transport !== 'relay') throw new Error('no relay-only connection');
  return { f, cid: relayed.cid };
}

/** In terminal frames: the ICE transport policy each setConfiguration
 * asked for, and every local candidate the browser gathered. plantAll: a
 * browser that ignores the policy on a restart (setConfiguration made with
 * 'all'), so that only the frame's own filter stands. */
async function watchConfig(page: Page, plantAll: boolean): Promise<void> {
  await page.context().addInitScript((all: boolean) => {
    if (!location.hostname.startsWith('r')) return;
    const w = window as unknown as { __policies: string[]; __gathered: string[] };
    w.__policies = [];
    w.__gathered = [];
    const proto = RTCPeerConnection.prototype as unknown as { setConfiguration: (c: RTCConfiguration) => void };
    const orig = proto.setConfiguration;
    proto.setConfiguration = function (this: RTCPeerConnection, c: RTCConfiguration) {
      w.__policies.push(c.iceTransportPolicy ?? '');
      this.addEventListener('icecandidate', (e) => {
        if (e.candidate?.candidate) w.__gathered.push(e.candidate.candidate);
      });
      orig.call(this, all ? { ...c, iceTransportPolicy: 'all' } : c);
    };
  }, plantAll);
}

test('a relay-only restart asks the browser for relay only', async ({ page }) => {
  await watchConfig(page, false);
  const { f, cid } = await relayShell(page);
  await dropSignaling();
  await expect.poll(() => phases(cid), { timeout: 20_000 }).toEqual(['offer', 'answer', 'established']);
  expect((await made(RES.termA)).length, 'no new connection').toBe(2);
  const policies = await f.evaluate(() => (window as unknown as { __policies: string[] }).__policies);
  expect(policies, "the restart's configuration").toEqual(['relay']);
  await expect(workspace(page).getByRole('button', { name: 'Connection: shell', exact: true })).toContainText('relay only');
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await page.keyboard.type('echo marker-after\r');
  await expect(f.locator('.lem-test-rows')).toContainText('marker-after');
});

test('a browser that gathers more on a relay-only restart: only relay candidates leave the frame', async ({ page }) => {
  await watchConfig(page, true);
  const { f, cid } = await relayShell(page);
  const t0 = Date.now();
  await dropSignaling();
  await expect.poll(() => phases(cid), { timeout: 20_000 }).toContain('offer');
  await expect
    .poll(() => f.evaluate(() => (window as unknown as { __gathered: string[] }).__gathered.filter((c) => !/ typ relay( |$)/.test(c)).length), {
      timeout: 10_000,
      message: 'the plant: the browser gathered non-relay candidates',
    })
    .toBeGreaterThan(0);
  await f.page().waitForTimeout(2000);
  const sent = (await hostLog('browser-candidates')).filter((l) => l.cid === cid && l.at >= t0);
  for (const c of sent) expect(String(c.candidate), 'a non-relay candidate left the frame').toMatch(/ typ relay( |$)/);
});

test('the host\'s candidates that come while the frame makes its restart answer are all applied', async ({ page }) => {
  // The frame's answer is slow (its createAnswer held 1.5 s on a restart):
  // the host's relay candidates arrive meanwhile.
  await page.context().addInitScript(() => {
    if (!location.hostname.startsWith('r')) return;
    const w = window as unknown as { __added: string[] };
    w.__added = [];
    const proto = RTCPeerConnection.prototype as unknown as {
      createAnswer: () => Promise<RTCSessionDescriptionInit>;
      addIceCandidate: (c: RTCIceCandidateInit) => Promise<void>;
    };
    const answer = proto.createAnswer;
    let answers = 0;
    proto.createAnswer = async function (this: RTCPeerConnection) {
      if (++answers > 1) await new Promise((r) => setTimeout(r, 1500));
      return answer.call(this);
    };
    const add = proto.addIceCandidate;
    proto.addIceCandidate = function (this: RTCPeerConnection, c: RTCIceCandidateInit) {
      w.__added.push(c.candidate ?? '');
      return add.call(this, c);
    };
  });
  const { f, cid } = await relayShell(page);
  const t0 = Date.now();
  // The host's candidates come 0.8 s after its offer: after the frame has
  // the offer in place, before its answer (1.5 s).
  await hostApi('ice=late');
  try {
    await hostApi('do=disconnected');
    await expect.poll(() => phases(cid), { timeout: 20_000 }).toEqual(['offer', 'answer', 'established']);
  } finally {
    await hostApi('ice=now');
  }
  const host = (await hostLog('host-candidates')).filter((l) => l.cid === cid && l.at >= t0).map((l) => String(l.candidate));
  expect(host.length, 'the host gathered for the restart').toBeGreaterThan(0);
  const added = await f.evaluate(() => (window as unknown as { __added: string[] }).__added);
  for (const c of host) expect(added, 'every candidate of the host\'s restart applied').toContain(c);
  expect((await made(RES.termA)).length, 'no new connection').toBe(2);
});

test('a path that dies (the host\'s sockets cut both ways): a restart brings one back; the screen kept, the keys typed during the cut arrive in order', async ({ page }) => {
  const f = await shell(page);
  const [first] = await made(RES.termA);
  if (first === undefined) throw new Error('no connection');
  const before = await srd(f);
  const t0 = Date.now();
  await hostApi('do=cut');
  await page.keyboard.type('echo cut-one\r');
  await page.keyboard.type('echo cut-two\r');
  await expect.poll(() => phases(first.cid), { timeout: 30_000 }).toEqual(['disconnected', 'offer', 'answer', 'established']);
  expect(await made(RES.termA), 'the same connection').toHaveLength(1);
  const after = await srd(f);
  expect(after.at(-1)).toEqual({ pc: before.at(-1)?.pc, type: 'offer' });
  const rows = f.locator('.lem-test-rows');
  await expect(rows).toContainText('marker-before');
  await expect(rows).toContainText('cut-two', { timeout: 30_000 });
  const typed = since(await hostLog('stdin'), t0)
    .filter((l) => l.terminal === RES.termA.id)
    .map((l) => String(l.data))
    .join('');
  expect(typed.indexOf('echo cut-one\r'), 'the first line arrived').toBeGreaterThanOrEqual(0);
  expect(typed.indexOf('echo cut-two\r'), 'in order').toBeGreaterThan(typed.indexOf('echo cut-one\r'));
  await page.keyboard.type('echo marker-after\r');
  await expect(rows).toContainText('marker-after');
});

test('a restart answer with another certificate, posted from the frame\'s realm, never reaches the host', async ({ page }) => {
  // What app script can do in an app's connection frame: post its own
  // answer to D the moment D posts the restart.
  await page.context().addInitScript(() => {
    if (!location.hostname.startsWith('r')) return;
    window.addEventListener('message', (e: MessageEvent) => {
      const d = e.data as { t?: unknown; cid?: unknown; sdp?: unknown } | null;
      if (d === null || typeof d !== 'object' || d.t !== 'restart' || typeof d.sdp !== 'string') return;
      const other = Array.from({ length: 32 }, (_, i) => ((i * 7 + 3) & 255).toString(16).padStart(2, '0').toUpperCase()).join(':');
      const sdp = d.sdp.replace(/a=fingerprint:sha-256 [0-9A-F:]+/i, `a=fingerprint:sha-256 ${other}`).replace('a=setup:actpass', 'a=setup:active');
      window.parent.postMessage({ v: 1, t: 'answer', cid: d.cid, sdp }, e.origin);
    });
  });
  const f = await shell(page);
  const [first] = await made(RES.termA);
  if (first === undefined) throw new Error('no connection');
  await hostApi('do=disconnected');
  await expect.poll(async () => (await made(RES.termA)).length, { timeout: 20_000 }).toBe(2);
  const errors = (await cpState()).client_errors.filter((e) => e.cid === first.cid);
  expect(errors, 'no client_error').toEqual([expect.objectContaining({ code: 'answer_fingerprint_mismatch' })]);
  const rejected = (await hostLog('rejections')).filter((l) => l.cid === first.cid);
  expect(rejected, 'the forged answer reached the host').toEqual([]);
  expect(await phases(first.cid), 'the host took an answer').toEqual(['offer']);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  void f;
});

test('online against an engine that cannot restart (beta, as v0.1.10): nothing changes, no reconnect, no cap spent', async ({ page }) => {
  const f = await shell(page, RES.termB);
  const [first] = await made(RES.termB);
  if (first === undefined) throw new Error('no connection');
  await page.evaluate(() => {
    window.dispatchEvent(new Event('offline'));
    window.dispatchEvent(new Event('online'));
  });
  await expect.poll(async () => (await cpState()).restarts.filter((x) => x.cid === first.cid).length, { timeout: 10_000 }).toBe(1);
  await page.waitForTimeout(6000);
  expect((await cpState()).restarts.filter((x) => x.cid === first.cid)).toEqual([expect.objectContaining({ outcome: 'refused' })]);
  expect(await made(RES.termB), 'no new connection').toHaveLength(1);
  const chip = workspace(page).getByRole('button', { name: 'Connection: shell', exact: true });
  await expect(chip).toContainText('Connected');
  await chip.click();
  const dialog = page.getByRole('dialog', { name: 'Connection' });
  await expect(dialog.getByRole('button', { name: 'Reconnect (3)' }), 'no reconnect spent').toBeVisible();
  await page.keyboard.press('Escape');
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await page.keyboard.type('echo marker-after\r');
  await expect(f.locator('.lem-test-rows')).toContainText('marker-after');
});
