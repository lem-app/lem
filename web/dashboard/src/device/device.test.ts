// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { decodeBase64Url, permitHash } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it } from 'vitest';
import { concat, deviceProofMessage, keyFingerprint, rosterGenesisMessage, sha256 } from './codec';
import { Device, genesisEntry, ROSTER_LOCK, SIG } from './device';
import { MemoryDeviceStore } from './store';
import { deviceVectors, fakeLocks, fromHex, toHex } from '@/test-device';

const importPub = (raw: Uint8Array) =>
  crypto.subtle.importKey('raw', raw, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);

describe('device key: the shared vectors', () => {
  for (const k of [deviceVectors.device, deviceVectors.other_device]) {
    it(`dk and the fingerprint a person compares, from ${k.fingerprint}'s public key`, async () => {
      const dk = await sha256(fromHex(k.pub_hex));
      expect(toHex(dk)).toBe(k.dk_hex);
      expect(keyFingerprint(dk)).toBe(k.fingerprint);
    });
  }

  it("the roster's first entry: message, entry text and head hash, byte for byte", async () => {
    const r = deviceVectors.roster;
    const pub = fromHex(deviceVectors.device.pub_hex);
    const dk = fromHex(deviceVectors.device.dk_hex);
    const m = rosterGenesisMessage(fromHex(r.root_hex), pub, dk);
    expect(toHex(m)).toBe(r.message_hex);
    const sig = fromHex(r.sig_hex);
    expect(genesisEntry(fromHex(r.root_hex), pub, dk, sig)).toBe(r.entry_json);
    expect(toHex(await sha256(concat([m, sig])))).toBe(r.hash_hex);
    expect(await crypto.subtle.verify(SIG, await importPub(pub), sig, m)).toBe(true);
  });

  for (const p of deviceVectors.proofs) {
    it(`proof ${p.id}: M_dev byte for byte, and the signature ${p.ok ? 'verifies' : 'does not'}`, async () => {
      const m = deviceProofMessage({
        cpOrigin: p.cp_origin,
        cid: p.cid,
        machineId: p.machine_id,
        keyVersion: p.key_version,
        permitHash: await permitHash(p.permit),
        res: p.res,
        act: p.act,
        fpH: fromHex(p.fp_h_hex),
        fpB: fromHex(p.fp_b_hex),
        dk: fromHex(p.dk_hex),
        rosterSeq: p.roster_seq,
        head: fromHex(p.roster_head_hex),
      });
      expect(toHex(m)).toBe(p.message_hex);
      const ok = await crypto.subtle.verify(SIG, await importPub(fromHex(p.pub_hex)), fromHex(p.sig_hex), m);
      expect(ok).toBe(p.ok);
    });
  }
});

describe('Device: this browser’s key', () => {
  it('the private key cannot be exported, by this page or anyone, and the store holds the key object', async () => {
    const store = new MemoryDeviceStore();
    const d = new Device('u_1', store, { locks: null });
    const id = await d.identity();
    const priv = id.keys.privateKey;
    expect(priv).toBeInstanceOf(CryptoKey);
    expect(priv.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('pkcs8', priv)).rejects.toThrow();
    await expect(crypto.subtle.exportKey('jwk', priv)).rejects.toThrow();
    const kept = store.ids.get('u_1');
    expect(kept?.keys.privateKey).toBe(priv);
    expect(Object.values(kept ?? {}).some((v) => v instanceof ArrayBuffer)).toBe(false);
    expect(id.pub).toHaveLength(65);
    expect(toHex(id.dk)).toBe(toHex(await sha256(id.pub)));
  });

  it('the roster of one is a valid first entry: signed by this key, naming it, its head the hash of it', async () => {
    const d = new Device('u_1', new MemoryDeviceStore(), { locks: null });
    const id = await d.identity();
    const e = JSON.parse(id.entry) as Record<string, unknown> & { device: { sig: string }; sig: string };
    expect(Object.keys(e)).toEqual(['root', 'seq', 'prev', 'op', 'device', 'epoch', 'boxes', 'by', 'sig']);
    expect(e).toMatchObject({ seq: 0, op: 'add', epoch: 0, boxes: [] });
    expect(decodeBase64Url(e.device.sig)).toEqual(id.pub);
    const m = rosterGenesisMessage(id.root, id.pub, id.dk);
    const sig = decodeBase64Url(e.sig);
    expect(await crypto.subtle.verify(SIG, id.keys.publicKey, sig, m)).toBe(true);
    expect(toHex(id.head)).toBe(toHex(await sha256(concat([m, sig]))));
  });

  it('two tabs signing in at once make one key and one roster: under the lock', async () => {
    const store = new MemoryDeviceStore();
    const locks = fakeLocks();
    const [a, b] = await Promise.all([
      new Device('u_1', store, { locks }).identity(),
      new Device('u_1', store, { locks }).identity(),
    ]);
    expect(toHex(a.dk)).toBe(toHex(b.dk));
    expect(a.entry).toBe(b.entry);
    expect(locks.names).toEqual([ROSTER_LOCK, ROSTER_LOCK]);
  });

  it('two tabs signing in at once make one key and one roster: without locks, the first write wins', async () => {
    const store = new MemoryDeviceStore();
    const [a, b] = await Promise.all([
      new Device('u_1', store, { locks: null }).identity(),
      new Device('u_1', store, { locks: null }).identity(),
    ]);
    expect(toHex(a.dk)).toBe(toHex(b.dk));
    expect(a.keys.privateKey).toBe(b.keys.privateKey);
    // A page loaded later uses the same.
    const c = await new Device('u_1', store, { locks: null }).identity();
    expect(c.entry).toBe(a.entry);
  });

  it('each user of the profile has a key of their own', async () => {
    const store = new MemoryDeviceStore();
    const a = await new Device('u_1', store, { locks: null }).identity();
    const b = await new Device('u_2', store, { locks: null }).identity();
    expect(toHex(a.dk)).not.toBe(toHex(b.dk));
  });

  it('pins are per user, and a pin set is read back', async () => {
    const store = new MemoryDeviceStore();
    const d = new Device('u_1', store, { locks: null });
    expect(await d.pin('m_1')).toBeNull();
    await d.setPin('m_1', { pub: 'x', key_version: 2, hostname: 'box' });
    expect(await d.pin('m_1')).toEqual({ pub: 'x', key_version: 2, hostname: 'box' });
    expect(d.pinNow('m_1')).toEqual({ pub: 'x', key_version: 2, hostname: 'box' });
    expect(await new Device('u_2', store, { locks: null }).pin('m_1')).toBeNull();
    expect(await new Device('u_1', store, { locks: null }).pin('m_1')).toMatchObject({ key_version: 2 });
  });
});
