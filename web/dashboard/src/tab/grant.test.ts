// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it } from 'vitest';
import type { TabGrant } from '@/device/delegation';
import { SIG, type ProofInput } from '@/device/device';
import { deviceVectors, fromHex, must, toHex, vectorTabKey } from '@/test-device';
import { TabDevice } from './grant';
import { tabDevice } from './shell';

const v = deviceVectors.delegation;
const p = must(deviceVectors.proofs.find((x) => x.id === 'terminal'));
const MACHINE_PUB = encodeBase64Url(new Uint8Array(32).fill(7));

const grant = (entries: string[] = [deviceVectors.roster.entry_json]): TabGrant => ({
  sig: fromHex(v.sig_hex),
  notAfterMs: v.not_after_ms,
  dk: fromHex(v.dk_hex),
  seq: v.roster_seq,
  head: fromHex(v.roster_head_hex),
  machinePub: MACHINE_PUB,
  keyVersion: p.key_version,
  entries,
});

const input = (chain?: string[]): ProofInput => ({
  cpOrigin: p.cp_origin,
  cid: p.cid,
  machineId: p.machine_id,
  keyVersion: p.key_version,
  permit: p.permit,
  res: p.res,
  act: p.act,
  fpH: fromHex(p.fp_h_hex),
  fpB: fromHex(p.fp_b_hex),
  ...(chain === undefined ? {} : { chain }),
});

async function tab(g = grant()) {
  const k = await vectorTabKey();
  const o = encodeBase64Url(fromHex(v.o_hex));
  return { ...k, dev: new TabDevice(k.key, k.jwk, o, g, v.t_origin) };
}

describe("a resource's own tab proves with its key, under the browser's grant", () => {
  it('pins the machine the browser pinned when it signed', async () => {
    const { dev } = await tab();
    expect(await dev.pin()).toEqual({ pub: MACHINE_PUB, key_version: p.key_version, hostname: '' });
  });

  it("answers with the grant's dk, rs and rh, the vectors' dg, and dp by the tab key over M_dev", async () => {
    const { dev, pub } = await tab();
    const a = await dev.prove(input());
    expect(a.dk).toBe(encodeBase64Url(fromHex(v.dk_hex)));
    expect(a.rs).toBe(v.roster_seq);
    expect(a.rh).toBe(encodeBase64Url(fromHex(v.roster_head_hex)));
    expect(a.dg).toBe(v.dg);
    expect(a).not.toHaveProperty('rc');
    // The tab's key signed the very message of the proof the vectors name, not the browser's key.
    const dp = decodeBase64Url(a.dp);
    expect(await crypto.subtle.verify(SIG, pub, dp, fromHex(p.message_hex))).toBe(true);
    const browser = await crypto.subtle.importKey(
      'raw',
      fromHex(deviceVectors.device.pub_hex),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    expect(await crypto.subtle.verify(SIG, browser, dp, fromHex(p.message_hex))).toBe(false);
    expect(toHex(dp)).not.toBe(p.sig_hex);
  });

  it('brings the machine the entries it lacks, and only to a roster that is a start of its own', async () => {
    const entries = ['e0', 'e1', 'e2'];
    const { dev } = await tab(grant(entries));
    expect((await dev.prove(input(['e0']))).rc).toEqual(['e1', 'e2']);
    expect((await dev.prove(input(['e0', 'e1']))).rc).toEqual(['e2']);
    expect(await dev.prove(input(entries))).not.toHaveProperty('rc');
    expect(await dev.prove(input(['x0']))).not.toHaveProperty('rc');
    expect(await dev.prove(input(['e0', 'e1', 'e2', 'e3']))).not.toHaveProperty('rc');
  });

  it('when the two chains begin at different checkpoints, by the machine head alone', async () => {
    // The grant kept from the checkpoint at 32; the machine still holds from its first entry.
    const kept = Array.from({ length: 40 }, (_, i) => `e${32 + i}`);
    const machine = Array.from({ length: 40 }, (_, i) => `e${i}`);
    const { dev } = await tab(grant(kept));
    expect((await dev.prove(input(machine))).rc).toEqual(kept.slice(8));
    // And the other way: the machine kept from a later checkpoint than the grant.
    const { dev: older } = await tab(grant(machine));
    expect((await older.prove(input(['e32', 'e33']))).rc).toEqual(machine.slice(34));
  });
});

describe("the tab's connection device", () => {
  it('none without a grant, or with a grant missing what it is checked by', async () => {
    const { key, jwk } = await vectorTabKey();
    const base = { key, jkt: 'j', since: 1 };
    const o = encodeBase64Url(fromHex(v.o_hex));
    expect(tabDevice(null, v.t_origin)).toBeUndefined();
    expect(tabDevice({ ...base, o, jwk }, v.t_origin)).toBeUndefined();
    expect(tabDevice({ ...base, jwk, grant: grant() }, v.t_origin)).toBeUndefined();
    expect(tabDevice({ ...base, o, grant: grant() }, v.t_origin)).toBeUndefined();
    expect(tabDevice({ ...base, o: 'AAAA', jwk, grant: grant() }, v.t_origin)).toBeUndefined();
    expect(tabDevice({ ...base, o, jwk, grant: grant() }, v.t_origin)).toBeInstanceOf(TabDevice);
  });
});
