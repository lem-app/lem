// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it } from 'vitest';
import type { TabGrant } from '@/device/delegation';
import { SIG, type ProofInput } from '@/device/device';
import { account, deviceVectors, fromHex, must, newBox, newPub, toHex, vectorTabKey } from '@/test-device';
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
    const entries = await chain(3);
    const { dev } = await tab(grant(entries));
    expect((await dev.prove(input(entries.slice(0, 1)))).rc).toEqual(entries.slice(1));
    expect((await dev.prove(input(entries.slice(0, 2)))).rc).toEqual(entries.slice(2));
    expect(await dev.prove(input(entries))).not.toHaveProperty('rc');
    expect(await dev.prove(input(await chain(1)))).not.toHaveProperty('rc');
    expect(await dev.prove(input(['not an entry']))).not.toHaveProperty('rc');
    expect(await dev.prove(input([...entries, ...(await chain(1))]))).not.toHaveProperty('rc');
  });

  it('when the two chains begin at different checkpoints, by the machine head alone', async () => {
    const all = await chain(8);
    // The grant kept from a later entry than the machine holds from.
    const { dev } = await tab(grant(all.slice(3)));
    expect((await dev.prove(input(all.slice(0, 5)))).rc).toEqual(all.slice(5));
    // And the other way: the machine kept from a later entry than the grant.
    const { dev: older } = await tab(grant(all));
    expect((await older.prove(input(all.slice(4, 6)))).rc).toEqual(all.slice(6));
  });

  it("finds the machine's head by its hash, not its text", async () => {
    const entries = await chain(3);
    const { dev } = await tab(grant(entries));
    // The machine's copy of the same entry, spaced otherwise: the same entry.
    const head = JSON.stringify(JSON.parse(must(entries[0])), null, 2);
    expect(head).not.toBe(entries[0]);
    expect((await dev.prove(input([head]))).rc).toEqual(entries.slice(1));
  });
});

// A real chain of n entries: one browser, then n - 1 more added.
async function chain(n: number): Promise<string[]> {
  const { a, slot } = await account();
  for (let i = 1; i < n; i++) await a.addBrowser(await newPub(), await newBox());
  return [...slot.entries];
}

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
