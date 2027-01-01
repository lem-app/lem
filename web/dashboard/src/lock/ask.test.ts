// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it, vi } from 'vitest';
import type { Timers } from '@/api/operations';
import { FakeControlPlane, LockedMachine, makeLock } from '@/test-lock';
import { sealedVectors } from '@/test-machine';
import { askLock as asked, OUTDATED, type Held } from './ask';
import { lockRequest, openBox, openReport, reportMessage } from './box';
import { sha256 } from './codec';

const now = 1_800_000_000;
const cpOrigin = 'https://app.lem.test';
const un = (h: string) => new Uint8Array(Buffer.from(h, 'hex'));
const NONE: Held = { from: 0, roster: { seq: 0 } };
const hex = (b: Uint8Array | null) => (b === null ? null : Buffer.from(b).toString('hex'));

// Time passes only when a test says so.
function hand() {
  const due = new Set<() => void>();
  const timers: Timers = {
    set: (fn) => {
      due.add(fn);
      return fn;
    },
    clear: (t) => void due.delete(t as () => void),
  };
  return { timers, late: () => due.forEach((fn) => fn()) };
}

async function setup() {
  const m = await LockedMachine.make('mch_1');
  const lock = await makeLock({ now });
  await m.lock(lock.lockId, lock.history);
  const cp = new FakeControlPlane([m], () => now);
  const clock = hand();
  return { m, lock, cp, clock, d: { ...pick(cp), cpOrigin, timers: clock.timers } };
}
const pick = (cp: FakeControlPlane) => ({ api: cp.api, signaling: cp.signaling });

describe('what a machine and the engine agree on', () => {
  const v = sealedVectors.lock;
  const b = { cpOrigin: v.cp_origin, machineId: v.machine_id, keyVersion: v.key_version };
  const importKey = async (d: string, pub: Uint8Array) =>
    crypto.subtle.importKey(
      'jwk',
      {
        kty: 'EC',
        crv: 'P-256',
        d: encodeBase64Url(un(d)),
        x: encodeBase64Url(pub.slice(1, 33)),
        y: encodeBase64Url(pub.slice(33)),
      },
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      ['deriveBits'],
    );

  it('opens every box', async () => {
    const lockKey = un(v.lock_key_hex);
    const priv = await importKey(v.lock_key_d_hex, lockKey);
    expect(hex(await openBox('lem-lock-shown-v1', b, priv, lockKey, un(v.shown.sealed_hex)))).toBe(
      v.shown.plain_hex,
    );
    expect(hex(await openBox('lem-lock-take-v1', b, priv, lockKey, un(v.take.sealed_hex)))).toBe(
      v.take.plain_hex,
    );
    // One use's box does not open as another's.
    expect(await openBox('lem-lock-take-v1', b, priv, lockKey, un(v.shown.sealed_hex))).toBeNull();
  });

  it('builds the request, and opens the report over it', async () => {
    const request = un(v.request_hex);
    const epk = request.slice(0, 65);
    expect(hex(lockRequest(epk, v.from, request.slice(69)))).toBe(v.request_hex);
    const sealed = un(v.report.sealed_hex);
    expect(hex(await reportMessage(b, request, sealed))).toBe(v.report_message_hex);
    const once = { priv: await importKey(v.epk_d_hex, epk), pub: epk };
    const open = (at: typeof b, q: Uint8Array) =>
      openReport(at, un(v.machine_pub_hex), once, q, sealed, un(v.report_sig_hex));
    expect(hex(await open(b, request))).toBe(v.report.plain_hex);
    expect(await open({ ...b, machineId: 'mch_other' }, request)).toBeNull();
    expect(await open(b, lockRequest(epk, v.from + 1, request.slice(69)))).toBeNull();
  });
});

describe('asking a machine for its lock', () => {
  // No machine here is too old for Lock.
  const askLock = async (...a: Parameters<typeof asked>) => {
    const r = await asked(...a);
    if (r === OUTDATED) throw new Error('too old');
    return r;
  };

  it('tells one that is too old, and one request too many, from silence', async () => {
    const { cp, d } = await setup();
    cp.refuse = () => 'engine_outdated';
    expect(await asked(d, 'mch_1', NONE)).toBe(OUTDATED);
    cp.refuse = () => 'rate_limited';
    await expect(asked(d, 'mch_1', NONE)).rejects.toMatchObject({ what: 'busy' });
    cp.refuse = () => null;
    cp.drop = () => true;
    expect(await asked(d, 'mch_1', NONE)).toBeNull();
  });

  it('gets the whole chain, and the key that signed it', async () => {
    const { m, lock, d } = await setup();
    const a = await askLock(d, 'mch_1', NONE);
    expect(a?.report.state).toBe('on');
    expect(a?.report.lock_id).toBe(encodeBase64Url(lock.lockId));
    expect(decodeBase64Url(a?.report.first ?? '')).toEqual(lock.history.first);
    expect(a?.machineKey).toEqual(m.machineKey);
  });

  // Each lie comes first and the true answer after it: whatever took the lie would return it.
  it('takes nothing that the named key did not sign for this very request', async () => {
    const { m, cp, d } = await setup();
    const stranger = await LockedMachine.make('mch_1');
    const coded = (a: { sealed: Uint8Array; sig: Uint8Array }) => ({
      sealed: encodeBase64Url(a.sealed),
      sig: encodeBase64Url(a.sig),
    });
    let old = { sealed: '', sig: '' };
    m.state = 'off';
    cp.relay = (r) => {
      old = { sealed: r.sealed, sig: r.sig };
      return [r];
    };
    expect((await askLock(d, 'mch_1', NONE))?.report.state).toBe('off');
    m.state = 'on';
    const lies: Record<string, FakeControlPlane['relay']> = {
      'the answer to an earlier request': (r) => [{ ...r, ...old }, r],
      'one of its own': async (r, q) => [
        { ...r, ...coded(await stranger.answer(decodeBase64Url(q.request))) },
        r,
      ],
      'the true signature over another box': (r) => [{ ...r, sealed: old.sealed }, r],
      'no box at all': (r) => [{ ...r, sealed: 'AA' }, r],
      'a report that breaks the schema': async (r, q) => {
        const doc = { state: 'off', key: encodeBase64Url(m.lockKey), surprise: 1 };
        return [{ ...r, ...coded(await m.seal(decodeBase64Url(q.request), doc as never)) }, r];
      },
    };
    for (const [what, lie] of Object.entries(lies)) {
      cp.relay = lie;
      expect((await askLock(d, 'mch_1', NONE))?.report.state, what).toBe('on');
    }
  });

  it('gives up on a machine that says nothing', async () => {
    const { cp, d, clock } = await setup();
    cp.relay = () => [];
    const waits = askLock(d, 'mch_1', NONE);
    await vi.waitFor(() => expect(cp.requests).toHaveLength(1));
    clock.late();
    expect(await waits).toBeNull();
  });

  it('names a key only as the control plane did, so the caller can tell a stranger', async () => {
    const { m, cp, d } = await setup();
    const stranger = await LockedMachine.make('mch_1');
    cp.machines.set('mch_1', stranger);
    const a = await askLock(d, 'mch_1', NONE);
    expect(a?.machineKey).toEqual(stranger.machineKey);
    expect(a?.machineKey).not.toEqual(m.machineKey);
  });

  it('asks anew each time, under a key made for that request', async () => {
    const { cp, d } = await setup();
    await askLock(d, 'mch_1', NONE);
    await askLock(d, 'mch_1', NONE);
    const [a, b] = cp.requests.map((q) => hex(decodeBase64Url(q.request).slice(0, 65)));
    expect(a).not.toBe(b);
  });

  it('hands over what only the machine can read', async () => {
    const { m, lock, cp, d } = await setup();
    const head = m.chain?.heads[0] ?? new Uint8Array();
    const take = { head: encodeBase64Url(head), changes: [] };
    const a = await askLock(d, 'mch_1', NONE, { lockKey: m.lockKey, keyVersion: 1, take });
    expect(a?.report.refused).toBeUndefined();
    const other = { ...take, changes: [encodeBase64Url(await sha256(lock.lockId))] };
    const b = await askLock(d, 'mch_1', NONE, { lockKey: m.lockKey, keyVersion: 1, take: other });
    expect(b?.report.refused).toBe('refused');
    for (const q of cp.requests)
      expect(Buffer.from(decodeBase64Url(q.request)).toString('latin1')).not.toContain('"changes"');
  });
});
