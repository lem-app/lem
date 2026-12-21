// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it } from 'vitest';
import { binding, thumbprint } from '@/tab/keys';
import { delegationMessage } from './codec';
import {
  delegationBlob,
  GRANT_LEN,
  grantMac,
  grantMacOk,
  grantMembers,
  jwkPoint,
  packGrant,
  parseEntries,
  rosterBytes,
  unpackGrant,
} from './delegation';
import { SIG } from './device';
import { deviceVectors, fromHex, must, toHex, vectorDevice, vectorTabKey } from '@/test-device';

const v = deviceVectors.delegation;
const importPub = (raw: Uint8Array) =>
  crypto.subtle.importKey('raw', raw, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
const MACHINE_PUB = encodeBase64Url(new Uint8Array(32).fill(7));

describe('a delegation to a tab: the shared vectors', () => {
  it("binding: SHA-256(o ‖ the tab key's RFC 7638 thumbprint)", async () => {
    const jkt = await thumbprint({ kty: 'EC', crv: 'P-256', x: v.jwk_x, y: v.jwk_y });
    expect(toHex(jkt)).toBe(v.jkt_hex);
    const b = await binding(encodeBase64Url(fromHex(v.o_hex)), encodeBase64Url(jkt));
    expect(toHex(decodeBase64Url(b))).toBe(v.binding_hex);
  });

  it('M_dg byte for byte, and the signature verifies under the signing browser', async () => {
    const m = delegationMessage({
      cpOrigin: v.cp_origin,
      tOrigin: v.t_origin,
      binding: fromHex(v.binding_hex),
      machineId: v.machine_id,
      res: v.res,
      notAfterMs: v.not_after_ms,
      dk: fromHex(v.dk_hex),
      rosterSeq: v.roster_seq,
      head: fromHex(v.roster_head_hex),
    });
    expect(toHex(m)).toBe(v.message_hex);
    const pub = await importPub(fromHex(deviceVectors.device.pub_hex));
    expect(await crypto.subtle.verify(SIG, pub, fromHex(v.sig_hex), m)).toBe(true);
  });

  it('dg byte for byte: sig ‖ u64 not_after_ms ‖ the tab key ‖ o ‖ str16 t_origin', () => {
    const point = jwkPoint({ x: v.jwk_x, y: v.jwk_y });
    expect(toHex(point)).toBe(v.tab_pub_hex);
    const dg = delegationBlob(
      { sig: fromHex(v.sig_hex), notAfterMs: v.not_after_ms },
      point,
      fromHex(v.o_hex),
      v.t_origin,
    );
    expect(encodeBase64Url(dg)).toBe(v.dg);
  });

  it("the tab key's signature over the proof terminal verifies", async () => {
    const p = must(deviceVectors.proofs.find((x) => x.id === 'terminal'));
    const { pub } = await vectorTabKey();
    expect(await crypto.subtle.verify(SIG, pub, fromHex(v.proof_sig_hex), fromHex(p.message_hex))).toBe(true);
  });

  it("Device.delegate signs exactly M_dg under the browser's current roster, and packs 176 bytes", async () => {
    // The vectors' tab origin is https://<label>.lem.test: a browser pinned to lem.test.
    const { device } = await vectorDevice('u_1', 'lem.test');
    const { d, entries, tOrigin } = await device.delegate({
      cpOrigin: v.cp_origin,
      tLabel: 'tabcdefghijklmnopqrst',
      originPort: '',
      binding: fromHex(v.binding_hex),
      machineId: v.machine_id,
      res: v.res,
      pin: { pub: MACHINE_PUB, key_version: 3, hostname: 'box' },
    });
    expect(tOrigin).toBe(v.t_origin);
    expect(d).toHaveLength(GRANT_LEN);
    expect(entries).toEqual([deviceVectors.roster.entry_json]);
    const g = must(unpackGrant(d, entries));
    expect(toHex(g.dk)).toBe(v.dk_hex);
    expect(g.seq).toBe(v.roster_seq);
    expect(toHex(g.head)).toBe(v.roster_head_hex);
    expect(g.notAfterMs).toBe(0);
    expect(g.machinePub).toBe(MACHINE_PUB);
    expect(g.keyVersion).toBe(3);
    const pub = await importPub(fromHex(deviceVectors.device.pub_hex));
    expect(await crypto.subtle.verify(SIG, pub, g.sig, fromHex(v.message_hex))).toBe(true);
  });
});

describe('the grant as the land fragment carries it', () => {
  const grant = () => ({
    sig: fromHex(v.sig_hex),
    notAfterMs: 0,
    dk: fromHex(v.dk_hex),
    seq: 5,
    head: fromHex(v.roster_head_hex),
    machinePub: MACHINE_PUB,
    keyVersion: 2,
  });

  it('packs and unpacks', () => {
    const d = packGrant(grant());
    expect(d).toHaveLength(176);
    expect(unpackGrant(d, ['e'])).toEqual({ ...grant(), entries: ['e'] });
  });

  it('refuses a d of any other length, or a key version 0', () => {
    const d = packGrant(grant());
    expect(unpackGrant(d.slice(0, 175), ['e'])).toBeNull();
    expect(unpackGrant(new Uint8Array([...d, 0]), ['e'])).toBeNull();
    expect(unpackGrant(packGrant({ ...grant(), keyVersion: 0 }), ['e'])).toBeNull();
  });

  it('r is a JSON array of 1 to 32 strings', () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    expect(parseEntries(rosterBytes(['a', 'b']))).toEqual(['a', 'b']);
    for (const bad of [
      '[]',
      '[1]',
      '["a",null]',
      '{"0":"a"}',
      '"a"',
      'nope',
      JSON.stringify(Array(33).fill('a')),
    ])
      expect(parseEntries(enc(bad)), bad).toBeNull();
    expect(parseEntries(Uint8Array.of(0x5b, 0x22, 0xff, 0x22, 0x5d))).toBeNull();
  });

  it('the seal holds d and r together under n, and nothing else', async () => {
    const n = crypto.getRandomValues(new Uint8Array(32));
    const d = packGrant(grant());
    const r = rosterBytes(['a']);
    const m = await grantMac(n, d, r);
    expect(await grantMacOk(n, d, r, m)).toBe(true);
    expect(await grantMacOk(crypto.getRandomValues(new Uint8Array(32)), d, r, m)).toBe(false);
    const d2 = d.slice();
    d2[0] = (d2[0] ?? 0) ^ 1;
    expect(await grantMacOk(n, d2, r, m)).toBe(false);
    expect(await grantMacOk(n, d, rosterBytes(['b']), m)).toBe(false);
    const members = await grantMembers(d, ['a'], encodeBase64Url(n));
    const got = Object.fromEntries(
      members
        .slice(1)
        .split('&')
        .map((p) => p.split('=')),
    ) as Record<string, string>;
    expect(Object.keys(got)).toEqual(['d', 'r', 'm']);
    expect(got.d).toBe(encodeBase64Url(d));
    expect(new TextDecoder().decode(decodeBase64Url(got.r ?? ''))).toBe('["a"]');
    expect(got.m).toBe(encodeBase64Url(m));
  });
});
