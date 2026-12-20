// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { decodeBase64Url, permitHash } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it } from 'vitest';
import { concat, deviceProofMessage, keyFingerprint, rosterGenesisMessage, sha256 } from './codec';
import { Device, genesisEntry, ROSTER_LOCK, SIG } from './device';
import { verifyRoster } from './roster';
import { MemoryDeviceStore } from './store';
import { branch, deviceVectors, fakeLocks, fromHex, must, newPub, toHex } from '@/test-device';
import { ZERO65 } from './codec';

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
    const e = JSON.parse(id.entries[0] ?? '') as Record<string, unknown> & {
      device: { sig: string };
      sig: string;
    };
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
    expect(a.entries).toEqual(b.entries);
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
    expect(c.entries).toEqual(a.entries);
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

describe('Device: the roster grows', () => {
  it('adding a browser: one entry signed by this key, the chain verifies with both on it', async () => {
    const store = new MemoryDeviceStore();
    const d = new Device('u_1', store, { locks: fakeLocks() });
    const before = await d.identity();
    const pub = await newPub();
    const id = await d.addBrowser(pub, ZERO65);
    expect(id.seq).toBe(1);
    expect(id.entries[0]).toBe(before.entries[0]);
    const h = await verifyRoster(id.entries);
    expect(toHex(h.hash)).toBe(toHex(id.head));
    expect(h.members.map((m) => toHex(m.sig))).toEqual([toHex(before.pub), toHex(pub)]);
    expect(must(store.ids.get('u_1')).entries).toEqual(id.entries);
    // A key already on it is not added again.
    await expect(d.addBrowser(pub, ZERO65)).rejects.toThrow();
    expect(must(store.ids.get('u_1')).seq).toBe(1);
  });

  it('two tabs adding at once make one chain: each appends to what the other stored', async () => {
    const store = new MemoryDeviceStore();
    const locks = fakeLocks();
    const a = new Device('u_1', store, { locks });
    await a.identity();
    const b = new Device('u_1', store, { locks });
    await b.identity();
    const [p1, p2] = [await newPub(), await newPub()];
    await Promise.all([a.addBrowser(p1, ZERO65), b.addBrowser(p2, ZERO65)]);
    const kept = must(store.ids.get('u_1'));
    expect(kept.entries).toHaveLength(3);
    const h = await verifyRoster(kept.entries);
    expect(h.members).toHaveLength(3);
    expect(toHex(h.hash)).toBe(toHex(kept.head));
  });

  it("joining another browser's roster: its chain replaces this one's, and its machines are pinned", async () => {
    const trusted = new Device('u_1', new MemoryDeviceStore(), { locks: null });
    const store = new MemoryDeviceStore();
    const joining = new Device('u_1', store, { locks: null });
    const own = await joining.identity();
    const t = await trusted.addBrowser(own.pub, ZERO65);
    const pin = { pub: 'A'.repeat(43), key_version: 1, hostname: 'box' };
    const id = await joining.joinRoster(t.entries, [['m_1', pin]]);
    expect(id.entries).toEqual(t.entries);
    expect(toHex(id.root)).toBe(toHex(t.root));
    expect(toHex(id.dk)).toBe(toHex(own.dk));
    expect(await joining.pin('m_1')).toEqual(pin);
    // A roster this browser is not on is not joined.
    const other = new Device('u_1', new MemoryDeviceStore(), { locks: null });
    await expect(joining.joinRoster((await other.identity()).entries, [])).rejects.toThrow();
    expect(must(store.ids.get('u_1')).entries).toEqual(t.entries);
  });

  it("the machine's roster: the same, behind, ahead, another root or a fork", async () => {
    const store = new MemoryDeviceStore();
    const d = new Device('u_1', store, { locks: fakeLocks() });
    const first = await d.identity();
    const ahead = await branch(store).addBrowser(await newPub(), ZERO65);
    const forked = await branch(store).addBrowser(await newPub(), ZERO65);
    expect(await d.reconcile(first.entries)).toEqual({ id: first });
    // Behind: the longer chain is taken and stored.
    const r = await d.reconcile(ahead.entries);
    expect(r.rc).toBeUndefined();
    expect(r.id.entries).toEqual(ahead.entries);
    expect(must(store.ids.get('u_1')).entries).toEqual(ahead.entries);
    // Now the machine is behind: it is given what it lacks.
    expect((await d.reconcile(first.entries)).rc).toEqual(ahead.entries.slice(1));
    // A fork and another roster: refused, nothing stored.
    await expect(d.reconcile(forked.entries)).rejects.toMatchObject({ why: 'fork' });
    const stranger = await new Device('u_1', new MemoryDeviceStore(), { locks: null }).identity();
    await expect(d.reconcile(stranger.entries)).rejects.toMatchObject({ why: 'foreign' });
    const bad = [...ahead.entries];
    bad[1] = (bad[1] ?? '').replace('"epoch":0', '"epoch":1');
    await expect(d.reconcile(bad)).rejects.toMatchObject({ why: 'foreign' });
    expect(must(store.ids.get('u_1')).entries).toEqual(ahead.entries);
  });
});
