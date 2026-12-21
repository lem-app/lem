// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { decodeBase64Url, encodeBase64Url, permitHash } from '@lem/runtime/lem-protocol.js';
import { accountKeys } from './account';
import { describe, expect, it } from 'vitest';
import { deviceProofMessage, isLowS, keyFingerprint, lowS, rosterAckMessage, sha256 } from './codec';
import {
  AlreadySetUp,
  Device,
  OriginRefused,
  ROSTER_LOCK,
  RosterNotStored,
  SIG,
  StepUpNeeded,
  signP1363,
  WRITE_TRIES,
  type RosterAck,
  type RosterSlot,
} from './device';
import { entryJson, entryMessage, parseEntry, verifyRoster } from './roster';
import { MemoryDeviceStore, type StoredChain } from './store';
import {
  account,
  branch,
  deviceVectors,
  fakeLocks,
  forgedRoster,
  fromHex,
  must,
  newBox,
  newPub,
  slotOf,
  toHex,
} from '@/test-device';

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
    const e = parseEntry(r.entry_json);
    expect(toHex(e.by)).toBe(toHex(dk));
    expect(toHex(must(e.devices[0]).box)).toBe(deviceVectors.device.box_pub_hex);
    const m = await entryMessage(e);
    expect(toHex(m)).toBe(r.message_hex);
    const sig = fromHex(r.sig_hex);
    expect(toHex(e.sig)).toBe(r.sig_hex);
    expect(entryJson(e)).toBe(r.entry_json);
    expect(toHex(await sha256(m))).toBe(r.hash_hex);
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
      // As the engine judges it: only the low s, and then the signature.
      const sig = fromHex(p.sig_hex);
      const ok =
        isLowS(sig) && (await crypto.subtle.verify(SIG, await importPub(fromHex(p.pub_hex)), sig, m));
      expect(ok).toBe(p.ok);
    });
  }
});

describe('Device: this browser’s key', () => {
  it('the private key cannot be exported, by this page or anyone, and the store holds the key object', async () => {
    const store = new MemoryDeviceStore();
    const d = new Device('u_1', store, { suffix: 'u.lem.test', locks: null });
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
    const d = new Device('u_1', new MemoryDeviceStore(), { suffix: 'u.lem.test', locks: null });
    const id = await d.identity();
    const e = JSON.parse(id.entries[0] ?? '') as Record<string, unknown> & {
      device: { sig: string; box: string };
      boxes: { to: string }[];
      sig: string;
    };
    expect(Object.keys(e)).toEqual([
      'root',
      'seq',
      'prev',
      'op',
      'device',
      'epoch',
      'boxes',
      'by',
      'note',
      'sig',
    ]);
    expect(e).toMatchObject({ seq: 0, op: 'add', epoch: 0 });
    expect(decodeBase64Url(e.device.sig)).toEqual(id.pub);
    expect(decodeBase64Url(e.device.box)).toEqual(id.boxPub);
    // The account's first key, boxed to this browser alone, opens here.
    expect(e.boxes.map((b) => b.to)).toEqual([encodeBase64Url(id.dk)]);
    expect((await accountKeys(id.entries, id)).size).toBe(1);
    const m = await entryMessage(parseEntry(must(id.entries[0])));
    const sig = decodeBase64Url(e.sig);
    expect(await crypto.subtle.verify(SIG, id.keys.publicKey, sig, m)).toBe(true);
    expect(toHex(id.head)).toBe(toHex(await sha256(m)));
    expect(toHex((await verifyRoster(id.entries)).hash)).toBe(toHex(id.head));
  });

  it('two tabs signing in at once make one key and one roster: under the lock', async () => {
    const store = new MemoryDeviceStore();
    const locks = fakeLocks();
    const [a, b] = await Promise.all([
      new Device('u_1', store, { suffix: 'u.lem.test', locks }).identity(),
      new Device('u_1', store, { suffix: 'u.lem.test', locks }).identity(),
    ]);
    expect(toHex(a.dk)).toBe(toHex(b.dk));
    expect(a.entries).toEqual(b.entries);
    expect(locks.names).toEqual([ROSTER_LOCK, ROSTER_LOCK]);
  });

  it('two tabs signing in at once make one key and one roster: without locks, the first write wins', async () => {
    const store = new MemoryDeviceStore();
    const [a, b] = await Promise.all([
      new Device('u_1', store, { suffix: 'u.lem.test', locks: null }).identity(),
      new Device('u_1', store, { suffix: 'u.lem.test', locks: null }).identity(),
    ]);
    expect(toHex(a.dk)).toBe(toHex(b.dk));
    expect(a.keys.privateKey).toBe(b.keys.privateKey);
    // A page loaded later uses the same.
    const c = await new Device('u_1', store, { suffix: 'u.lem.test', locks: null }).identity();
    expect(c.entries).toEqual(a.entries);
  });

  it('each user of the profile has a key of their own', async () => {
    const store = new MemoryDeviceStore();
    const a = await new Device('u_1', store, { suffix: 'u.lem.test', locks: null }).identity();
    const b = await new Device('u_2', store, { suffix: 'u.lem.test', locks: null }).identity();
    expect(toHex(a.dk)).not.toBe(toHex(b.dk));
  });

  it('pins are per user, and a pin set is read back', async () => {
    const store = new MemoryDeviceStore();
    const d = new Device('u_1', store, { suffix: 'u.lem.test', locks: null });
    expect(await d.pin('m_1')).toBeNull();
    await d.setPin('m_1', { pub: 'x', key_version: 2, hostname: 'box' });
    expect(await d.pin('m_1')).toEqual({ pub: 'x', key_version: 2, hostname: 'box' });
    expect(d.pinNow('m_1')).toEqual({ pub: 'x', key_version: 2, hostname: 'box' });
    expect(await new Device('u_2', store, { suffix: 'u.lem.test', locks: null }).pin('m_1')).toBeNull();
    expect(await new Device('u_1', store, { suffix: 'u.lem.test', locks: null }).pin('m_1')).toMatchObject({
      key_version: 2,
    });
  });
});

describe('Device: the roster grows', () => {
  it('adding a browser: one entry signed by this key, the chain verifies with both on it', async () => {
    const store = new MemoryDeviceStore();
    const d = new Device('u_1', store, { suffix: 'u.lem.test', locks: fakeLocks() });
    const before = await d.identity();
    const pub = await newPub();
    const id = await d.addBrowser(pub, await newBox());
    expect(id.seq).toBe(1);
    expect(id.entries[0]).toBe(before.entries[0]);
    const h = await verifyRoster(id.entries);
    expect(toHex(h.hash)).toBe(toHex(id.head));
    expect(h.members.map((m) => toHex(m.sig))).toEqual([toHex(before.pub), toHex(pub)]);
    expect(must(store.ids.get('u_1')).entries).toEqual(id.entries);
    // A key already on it is not added again.
    await expect(d.addBrowser(pub, await newBox())).rejects.toThrow();
    expect(must(store.ids.get('u_1')).seq).toBe(1);
    // Every member has a box key: 65 zero bytes is none, nor is a zero signing key.
    await expect(d.addBrowser(await newPub(), new Uint8Array(65))).rejects.toThrow();
    await expect(d.addBrowser(new Uint8Array(65), await newBox())).rejects.toThrow();
    expect(must(store.ids.get('u_1')).seq).toBe(1);
  });

  it('two tabs adding at once make one chain: each appends to what the other stored', async () => {
    const store = new MemoryDeviceStore();
    const locks = fakeLocks();
    const a = new Device('u_1', store, { suffix: 'u.lem.test', locks });
    await a.identity();
    const b = new Device('u_1', store, { suffix: 'u.lem.test', locks });
    await b.identity();
    const [p1, p2] = [await newPub(), await newPub()];
    await Promise.all([a.addBrowser(p1, await newBox()), b.addBrowser(p2, await newBox())]);
    const kept = must(store.ids.get('u_1'));
    expect(kept.entries).toHaveLength(3);
    const h = await verifyRoster(kept.entries);
    expect(h.members).toHaveLength(3);
    expect(toHex(h.hash)).toBe(toHex(kept.head));
  });

  it("joining another browser's roster: its chain replaces this one's, and its machines are pinned", async () => {
    const trusted = new Device('u_1', new MemoryDeviceStore(), { suffix: 'u.lem.test', locks: null });
    const store = new MemoryDeviceStore();
    const joining = new Device('u_1', store, { suffix: 'u.lem.test', locks: null });
    const own = await joining.identity();
    const t = await trusted.addBrowser(own.pub, own.boxPub);
    const pin = { pub: 'A'.repeat(43), key_version: 1, hostname: 'box' };
    const id = await joining.joinRoster(t.entries, [['m_1', pin]], 'u.lem.test');
    expect(id.entries).toEqual(t.entries);
    expect(toHex(id.root)).toBe(toHex(t.root));
    expect(toHex(id.dk)).toBe(toHex(own.dk));
    expect(await joining.pin('m_1')).toEqual(pin);
    // A roster this browser is not on is not joined.
    const other = new Device('u_1', new MemoryDeviceStore(), { suffix: 'u.lem.test', locks: null });
    await expect(joining.joinRoster((await other.identity()).entries, [], 'u.lem.test')).rejects.toThrow();
    expect(must(store.ids.get('u_1')).entries).toEqual(t.entries);
  });

  it("the machine's roster: the same, behind, ahead, another root or a fork", async () => {
    const store = new MemoryDeviceStore();
    const d = new Device('u_1', store, { suffix: 'u.lem.test', locks: fakeLocks() });
    const first = await d.identity();
    const ahead = await branch(store).addBrowser(await newPub(), await newBox());
    const forked = await branch(store).addBrowser(await newPub(), await newBox());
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
    const stranger = await new Device('u_1', new MemoryDeviceStore(), {
      suffix: 'u.lem.test',
      locks: null,
    }).identity();
    await expect(d.reconcile(stranger.entries)).rejects.toMatchObject({ why: 'foreign' });
    const bad = [...ahead.entries];
    bad[1] = (bad[1] ?? '').replace('"epoch":0', '"epoch":1');
    await expect(d.reconcile(bad)).rejects.toMatchObject({ why: 'foreign' });
    expect(must(store.ids.get('u_1')).entries).toEqual(ahead.entries);
  });
});

describe('Device: the origin suffix is pinned with the key', () => {
  const PIN = { pub: 'A'.repeat(43), key_version: 1, hostname: 'box' };

  it('kept at genesis, and every later load under it goes on as before', async () => {
    const store = new MemoryDeviceStore();
    const id = await new Device('u_1', store, { suffix: 'u.lem.test', locks: null }).identity();
    expect(id.suffix).toBe('u.lem.test');
    expect(must(store.ids.get('u_1')).suffix).toBe('u.lem.test');
    const again = new Device('u_1', store, { suffix: 'u.lem.test', locks: null });
    expect(await again.originSuffix()).toBe('u.lem.test');
    await again.setPin('m_1', PIN);
    expect(await again.pin('m_1')).toEqual(PIN);
  });

  it('a page served with another suffix after genesis: no key, no frame suffix, no delegation, and the pin stays', async () => {
    const store = new MemoryDeviceStore();
    const first = new Device('u_1', store, { suffix: 'u.lem.test', locks: null });
    await first.identity();
    await first.setPin('m_1', PIN);
    const served = new Device('u_1', store, { suffix: 'evil.example', locks: null });
    const refused = { pinned: 'u.lem.test', served: 'evil.example' };
    await expect(served.identity()).rejects.toBeInstanceOf(OriginRefused);
    await expect(served.identity()).rejects.toMatchObject(refused);
    await expect(served.originSuffix()).rejects.toMatchObject(refused);
    await expect(
      served.delegate({
        cpOrigin: 'https://app.lem.test',
        tLabel: 'tabcdefghijklmnopqrst',
        originPort: '',
        binding: new Uint8Array(32),
        machineId: 'm_1',
        res: 'trm_1',
        pin: PIN,
      }),
    ).rejects.toMatchObject(refused);
    expect(must(store.ids.get('u_1')).suffix).toBe('u.lem.test');
  });

  it('the delegation signs the tab origin made under the pinned suffix', async () => {
    const d = new Device('u_1', new MemoryDeviceStore(), { suffix: 'u.lem.test', locks: null });
    const { tOrigin } = await d.delegate({
      cpOrigin: 'https://app.lem.test',
      tLabel: 'tabcdefghijklmnopqrst',
      originPort: '8443',
      binding: new Uint8Array(32),
      machineId: 'm_1',
      res: 'trm_1',
      pin: PIN,
    });
    expect(tOrigin).toBe('https://tabcdefghijklmnopqrst.u.lem.test:8443');
  });

  it("a record that holds no suffix: refused as a mismatch, never takes the page's, never a new key", async () => {
    const store = new MemoryDeviceStore();
    await new Device('u_1', store, { suffix: 'u.lem.test', locks: null }).identity();
    const before = { ...must(store.ids.get('u_1')), suffix: '' };
    store.ids.set('u_1', before);
    const d = new Device('u_1', store, { suffix: 'u.lem.test', locks: null });
    await expect(d.identity()).rejects.toMatchObject({ pinned: '', served: 'u.lem.test' });
    await expect(d.originSuffix()).rejects.toBeInstanceOf(OriginRefused);
    expect(store.ids.get('u_1')).toBe(before);
  });

  it('joining with a suffix other than its own: refused, nothing changed', async () => {
    const trusted = new Device('u_1', new MemoryDeviceStore(), { suffix: 'evil.example', locks: null });
    const store = new MemoryDeviceStore();
    const joining = new Device('u_1', store, { suffix: 'u.lem.test', locks: null });
    const own = await joining.identity();
    const t = await trusted.addBrowser(own.pub, own.boxPub);
    await expect(joining.joinRoster(t.entries, [['m_1', PIN]], 'evil.example')).rejects.toBeInstanceOf(
      OriginRefused,
    );
    expect(must(store.ids.get('u_1')).entries).toEqual(own.entries);
    expect(await joining.pin('m_1')).toBeNull();
  });
});

describe('Device: joining another roster takes nothing from a browser that is set up', () => {
  const MINE = { pub: 'A'.repeat(43), key_version: 1, hostname: 'box' };
  const THEIRS = { pub: 'B'.repeat(43), key_version: 1, hostname: 'box' };

  // A stranger (or the host, with a browser key of its own) adds this browser's key to its own
  // roster and claims this browser's machine with its own key.
  async function strangerAdding(pub: Uint8Array) {
    const stranger = new Device('u_1', new MemoryDeviceStore(), { suffix: 'u.lem.test', locks: null });
    return stranger.addBrowser(pub, await newBox());
  }

  it('a browser that holds a machine pin: refused, its roster and its pin unchanged', async () => {
    const store = new MemoryDeviceStore();
    const owner = new Device('u_1', store, { suffix: 'u.lem.test', locks: fakeLocks() });
    const own = await owner.identity();
    await owner.setPin('m_1', MINE);
    expect(await owner.canJoin()).toBe(false);
    const t = await strangerAdding(own.pub);
    await expect(owner.joinRoster(t.entries, [['m_1', THEIRS]], 'u.lem.test')).rejects.toBeInstanceOf(
      AlreadySetUp,
    );
    expect(must(store.ids.get('u_1')).entries).toEqual(own.entries);
    expect(await owner.pin('m_1')).toEqual(MINE);
    expect(must(store.pinned.get('u_1')).get('m_1')).toEqual(MINE);
  });

  it('a browser whose roster has another browser on it: refused, its roster unchanged', async () => {
    const store = new MemoryDeviceStore();
    const owner = new Device('u_1', store, { suffix: 'u.lem.test', locks: fakeLocks() });
    const own = await owner.identity();
    const grown = await owner.addBrowser(await newPub(), await newBox());
    expect(await owner.canJoin()).toBe(false);
    const t = await strangerAdding(own.pub);
    await expect(owner.joinRoster(t.entries, [], 'u.lem.test')).rejects.toBeInstanceOf(AlreadySetUp);
    expect(must(store.ids.get('u_1')).entries).toEqual(grown.entries);
  });

  it('a pin stored while the join was under way is never written over', async () => {
    // Another tab of this browser links m_1 between the join's look and its pins.
    class Racing extends MemoryDeviceStore {
      override async replaceChain(userId: string, from: Uint8Array, to: StoredChain): Promise<boolean> {
        const ok = await super.replaceChain(userId, from, to);
        await this.setPin(userId, 'm_1', MINE);
        return ok;
      }
    }
    const store = new Racing();
    const joining = new Device('u_1', store, { suffix: 'u.lem.test', locks: null });
    const own = await joining.identity();
    expect(await joining.canJoin()).toBe(true);
    const trusted = new Device('u_1', new MemoryDeviceStore(), { suffix: 'u.lem.test', locks: null });
    const t = await trusted.addBrowser(own.pub, own.boxPub);
    await joining.joinRoster(
      t.entries,
      [
        ['m_1', THEIRS],
        ['m_2', THEIRS],
      ],
      'u.lem.test',
    );
    expect(await joining.pin('m_1')).toEqual(MINE);
    expect(await joining.pin('m_2')).toEqual(THEIRS);
  });
});

describe('Device: removing a browser', () => {
  it('a new epoch whose key is boxed to the browsers that stay; the removed one learns it was removed and writes nothing', async () => {
    const { a, b, aid, bid, slot } = await account();
    expect((await accountKeys(bid.entries, bid)).size).toBe(1);
    const after = await a.removeBrowser(bid.dk);
    const head = await verifyRoster(after.entries);
    expect(head.epoch).toBe(1);
    expect(head.members.map((m) => toHex(m.dk))).toEqual([toHex(aid.dk)]);
    expect([...(await accountKeys(after.entries, after)).keys()]).toEqual([0, 1]);
    expect(slot.entries).toEqual(after.entries);
    // The removed browser takes the removal from the slot, and opens no key of the new epoch.
    expect(await b.sync()).toBe('removed');
    const gone = await b.current();
    expect([...(await accountKeys(gone.entries, gone)).keys()]).toEqual([0]);
    await expect(b.addBrowser(await newPub(), await newBox())).rejects.toThrow();
    await expect(b.removeBrowser(aid.dk)).rejects.toThrow();
    expect(slot.entries).toEqual(after.entries);
  });

  describe('a removal is not done until the machines have it', () => {
    const ed = { name: 'Ed25519' } as const;
    const machine = async (id: string, hostname: string, root: Uint8Array) => {
      const k = (await crypto.subtle.generateKey(ed, true, ['sign', 'verify'])) as CryptoKeyPair;
      const pub = new Uint8Array(await crypto.subtle.exportKey('raw', k.publicKey));
      const sign = async (
        rs: number,
        rh: Uint8Array,
        as = id,
        kv = 1,
        pn = 0,
        under = root,
      ): Promise<RosterAck> => ({
        machine_id: as,
        rs,
        rh: encodeBase64Url(rh),
        kv,
        pn,
        sig: encodeBase64Url(
          new Uint8Array(
            await crypto.subtle.sign(ed, k.privateKey, rosterAckMessage(as, kv, pn, under, rs, rh)),
          ),
        ),
      });
      return { id, pin: { pub: encodeBase64Url(pub), key_version: 1, hostname }, sign };
    };
    it("a machine's secret asked for before a removal is dropped once this browser holds the removal, on its own page or another's", async () => {
      const acc = await account();
      const cStore = new MemoryDeviceStore();
      const c = new Device('u_1', cStore, { suffix: 'u.lem.test', locks: null, slot: acc.slot });
      const cid = await c.identity();
      const t = await acc.a.addBrowser(cid.pub, cid.boxPub, 'Chrome on Windows');
      await c.joinRoster(t.entries, [], 'u.lem.test');
      expect(await c.sync()).toBe('ok');
      const m = await machine('m_1', 'atlas', acc.aid.root);
      const km = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(7), 'HKDF', false, [
        'deriveKey',
      ]);
      for (const d of [acc.a, c]) {
        await d.setPin('m_1', m.pin);
        await d.keepSecret('m_1', { key: km, epoch: 1, ae: await d.accountEpoch() });
        expect(await d.secret('m_1')).not.toBeNull();
      }
      // The remover's page.
      const after = await acc.a.removeBrowser(acc.bid.dk);
      expect(await acc.a.secret('m_1')).toBeNull();
      // A page that has not read the roster since: the machine's signed head, ahead of its own, has
      // it read the roster, and the secret goes.
      expect(await c.secret('m_1'), 'not yet read').not.toBeNull();
      expect(await c.takeAck(await m.sign(after.seq, after.head))).toBe(true);
      await expect.poll(async () => (await c.current()).seq).toBe(after.seq);
      expect(await c.secret('m_1')).toBeNull();
      // One kept before the account had epochs recorded is asked for again once.
      await cStore.keepSecret('u_1', 'm_1', { key: km, epoch: 1 });
      expect(await c.secret('m_1')).toBeNull();
    });

    // a, b and two machines a pinned; the courier answers for the machines it reaches.
    const world = async (reached: Set<string>) => {
      const acc = await account();
      const m1 = await machine('m_1', 'atlas', acc.aid.root);
      const m2 = await machine('m_2', 'borealis', acc.aid.root);
      for (const m of [m1, m2]) await acc.a.setPin(m.id, m.pin);
      const delivered: string[] = [];
      acc.a.useCourier({
        deliver: async (id) => {
          delivered.push(id);
          if (!reached.has(id)) return;
          const m = id === m1.id ? m1 : m2;
          const id2 = await acc.a.current();
          const ack = await m.sign(id2.seq, id2.head);
          acc.slot.acks.push(ack);
          await acc.a.takeAck(ack);
        },
      });
      return { ...acc, m1, m2, delivered };
    };
    const status = async (d: Device) =>
      Object.fromEntries(must(await d.removal()).machines.map((m) => [m.hostname, m.confirmed]));

    it('each machine is sent the roster; one the host drops stays unconfirmed, and says so to every browser', async () => {
      const w = await world(new Set(['m_1']));
      await w.a.removeBrowser(w.bid.dk);
      expect(w.delivered.sort()).toEqual(['m_1', 'm_2']);
      expect(await status(w.a)).toEqual({ atlas: true, borealis: false });
      // Another tab of a, from the stored acknowledgements alone.
      const again = new Device('u_1', w.aStore, { suffix: 'u.lem.test', locks: null, slot: w.slot });
      expect(await again.sync()).toBe('ok');
      expect(await status(again)).toEqual({ atlas: true, borealis: false });
      // Try again reaches only what is still unconfirmed.
      w.delivered.length = 0;
      await w.a.deliverRemoval();
      expect(w.delivered).toEqual(['m_2']);
    });

    it("a forged or replayed acknowledgement confirms nothing: another machine's key, an older head, another removal, another key version", async () => {
      const w = await world(new Set());
      const before = await w.a.current();
      await w.a.removeBrowser(w.bid.dk);
      const after = await w.a.current();
      // m_2 signs as m_1.
      const forged = await w.m2.sign(after.seq, after.head, 'm_1');
      expect(await w.a.takeAck(forged)).toBe(false);
      // m_1's own word, but on the head before the removal.
      expect(await w.a.takeAck(await w.m1.sign(before.seq, before.head))).toBe(true);
      // m_1's own word at the removal's sequence, on another roster's entry there.
      const other = await w.m1.sign(after.seq, await sha256(after.head));
      expect(await w.a.takeAck(other)).toBe(true);
      // Under a key version the pin does not hold.
      expect(await w.a.takeAck(await w.m1.sign(after.seq, after.head, 'm_1', 2))).toBe(false);
      // A signature over another head than it names.
      const swapped = { ...(await w.m1.sign(after.seq + 1, after.head)), rs: after.seq };
      expect(await w.a.takeAck(swapped)).toBe(false);
      expect(await status(w.a)).toEqual({ atlas: false, borealis: false });
      // The real one, at last.
      expect(await w.a.takeAck(await w.m1.sign(after.seq, after.head))).toBe(true);
      expect(await status(w.a)).toEqual({ atlas: true, borealis: false });
    });

    it('an acknowledgement from before lem approve --replace, replayed, says nothing of the roster held since', async () => {
      const w = await world(new Set());
      await w.a.removeBrowser(w.bid.dk);
      const after = await w.a.current();
      const old = await w.m1.sign(after.seq, after.head);
      expect(await w.a.takeAck(old)).toBe(true);
      expect(await status(w.a)).toEqual({ atlas: true, borealis: false });
      // Replaced onto another roster from the same start: its first word since.
      expect(await w.a.takeAck(await w.m1.sign(after.seq, await sha256(after.head), 'm_1', 1, 1))).toBe(true);
      expect(await status(w.a)).toEqual({ atlas: false, borealis: false });
      // The host serves the old one again.
      expect(await w.a.takeAck(old)).toBe(true);
      expect(await status(w.a)).toEqual({ atlas: false, borealis: false });
      // Its count is signed, and so is the root.
      expect(await w.a.takeAck({ ...old, pn: 2 })).toBe(false);
      const elsewhere = crypto.getRandomValues(new Uint8Array(32));
      expect(await w.a.takeAck(await w.m1.sign(after.seq, after.head, 'm_1', 1, 3, elsewhere))).toBe(false);
    });

    it('a later removal needs confirming again', async () => {
      const w = await world(new Set(['m_1', 'm_2']));
      await w.a.removeBrowser(w.bid.dk);
      expect(await status(w.a)).toEqual({ atlas: true, borealis: true });
      const c = await newPub();
      await w.a.addBrowser(c, await newBox());
      const st = must(await w.a.removal());
      w.delivered.length = 0;
      await w.a.removeBrowser(await sha256(c));
      expect(must(await w.a.removal()).seq).toBeGreaterThan(st.seq);
      expect(w.delivered.sort()).toEqual(['m_1', 'm_2']);
      expect(await status(w.a)).toEqual({ atlas: true, borealis: true });
    });
  });

  it('the last browser stays on the roster', async () => {
    const d = new Device('u_1', new MemoryDeviceStore(), { suffix: 'u.lem.test', locks: null });
    const id = await d.identity();
    await expect(d.removeBrowser(id.dk)).rejects.toThrow();
  });

  it('forget: removes itself while another browser stays, then its key; the last browser says it stays listed', async () => {
    const { a, b, bStore, slot, bid } = await account();
    expect((await b.forget(0)).out).toBe('removed');
    expect(bStore.ids.size).toBe(0);
    expect((await verifyRoster(slot.entries)).members.some((m) => toHex(m.dk) === toHex(bid.dk))).toBe(false);
    await expect(b.identity()).rejects.toThrow();
    expect(await a.sync()).toBe('ok');
    const aStore = new MemoryDeviceStore();
    const only = new Device('u_1', aStore, { suffix: 'u.lem.test', locks: null });
    await only.identity();
    expect((await only.forget(0)).out).toBe('kept');
    expect(aStore.ids.size).toBe(0);
  });

  it('checkpoints every 32 entries, and a holder keeps at most 64, from a checkpoint', async () => {
    const d = new Device('u_1', new MemoryDeviceStore(), { suffix: 'u.lem.test', locks: null });
    await d.identity();
    let id = await d.current();
    while (id.seq < 70) {
      const pub = await newPub();
      await d.addBrowser(pub, await newBox());
      id = await d.removeBrowser(await sha256(pub));
    }
    expect(id.entries.length).toBeLessThanOrEqual(64);
    const first = parseEntry(must(id.entries[0]));
    expect(first.op).toBe('checkpoint');
    expect(first.seq % 32).toBe(0);
    expect(
      id.entries
        .map((t) => parseEntry(t))
        .filter((e) => e.op === 'checkpoint')
        .map((e) => e.seq % 32),
    ).toEqual([0, 0]);
    expect(toHex((await verifyRoster(id.entries)).hash)).toBe(toHex(id.head));
  }, 120_000);
});

describe('Device: the account roster between browsers', () => {
  it("another browser's add and machine are notices at its next load, from the roster: who, what, when; its own are not", async () => {
    const { a, b } = await account();
    const c = await newPub();
    await a.addBrowser(c, await newBox(), 'Chrome on macOS');
    const mpub = encodeBase64Url(new Uint8Array(32).fill(7));
    await a.pinMachine('m_9', { pub: mpub, key_version: 1, hostname: 'workstation' });
    expect(await a.notices()).toEqual([]);
    expect(await b.sync()).toBe('ok');
    const n = await b.notices();
    expect(n.map((x) => [x.op, x.name, x.by, x.removable])).toEqual([
      ['add', 'Chrome on macOS', 'Firefox on Linux', true],
      ['machine', 'workstation', 'Firefox on Linux', true],
    ]);
    expect(n[0]?.subject).toBe(keyFingerprint(await sha256(c)));
    expect(typeof n[0]?.at).toBe('number');
    // The machine a member pinned is pinned here: the member's signed word.
    expect(await b.pin('m_9')).toEqual({ pub: mpub, key_version: 1, hostname: 'workstation' });
    // Seeing the later notice leaves the earlier one in view: each is seen by itself.
    await b.acknowledge(must(n.at(-1)).seq);
    expect((await b.notices()).map((x) => x.op)).toEqual(['add']);
    // And so it stays in another tab, from what is stored.
    expect(
      (await new Device('u_1', b['store'], { suffix: 'u.lem.test', locks: null }).notices()).map((x) => x.op),
    ).toEqual(['add']);
    await b.acknowledge(must(n[0]).seq);
    expect(await b.notices()).toEqual([]);
    // The browsers, this one first, each with who added it.
    const rows = await b.browsers();
    expect(rows.map((r) => [r.me, r.name, r.addedBy])).toEqual([
      [true, 'Safari on iPhone', 'Firefox on Linux'],
      [false, 'Firefox on Linux', null],
      [false, 'Chrome on macOS', 'Firefox on Linux'],
    ]);
  });

  it('a slot that replays an older roster takes nothing back; one that does not connect is not believed, nor written over', async () => {
    const { a, b, bid, slot } = await account();
    const before = [...slot.entries];
    const after = await a.removeBrowser(bid.dk);
    slot.entries = before;
    expect(await a.sync()).toBe('ok');
    expect((await a.current()).entries).toEqual(after.entries);
    expect(slot.entries).toEqual(after.entries);
    slot.entries = before;
    expect(await b.sync()).toBe('ok');
    const junk = [must(before[0]).replace('"seq":0', '"seq":1')];
    slot.entries = junk;
    expect(await a.sync()).toBe('foreign');
    expect(slot.entries).toEqual(junk);
    expect((await a.current()).entries).toEqual(after.entries);
    // Shown the account's roster again, it is back to normal.
    slot.entries = after.entries;
    expect(await a.sync()).toBe('ok');
  });

  it('an honest longer roster is taken; two rosters from one entry are a conflict, and nothing more is written', async () => {
    const { a, b, aStore, slot } = await account();
    const other = await branch(aStore).addBrowser(await newPub(), await newBox());
    await a.addBrowser(await newPub(), await newBox());
    expect(await b.sync()).toBe('ok');
    expect((await b.current()).entries).toEqual(slot.entries);
    // The control plane shows another roster grown from the same entry.
    const held = [...slot.entries];
    slot.entries = other.entries;
    expect(await a.sync()).toBe('fork');
    expect(a.rosterState()).toBe('fork');
    await expect(a.addBrowser(await newPub(), await newBox())).rejects.toThrow('roster conflict');
    expect((await a.current()).entries).toEqual(held);
  });
});

describe('P-256: only the low s', () => {
  it('every signature this browser makes has a low s, and lowS takes the high one to its twin', async () => {
    const k = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const msg = new TextEncoder().encode('lem low s');
    let high = 0;
    for (let i = 0; i < 32; i++) {
      const raw = new Uint8Array(await crypto.subtle.sign(SIG, k.privateKey, msg));
      if (!isLowS(raw)) high++;
      const low = lowS(raw);
      expect(isLowS(low)).toBe(true);
      expect(await crypto.subtle.verify(SIG, k.publicKey, low, msg)).toBe(true);
      expect(isLowS(lowS(low))).toBe(true);
      expect(await signP1363(k.privateKey, msg).then(isLowS)).toBe(true);
    }
    // WebCrypto gives either form: half of 32 tries are high but for a 2^-32 chance.
    expect(high).toBeGreaterThan(0);
  });
});

describe('Device: the account roster is judged from this browser own chain', () => {
  it('a chain the control plane made under the account root is foreign, never a fork, and nothing of it is taken', async () => {
    const { a, slot } = await account();
    const mine = (await a.current()).entries;
    slot.entries = await forgedRoster((await a.current()).root);
    expect(await a.sync()).toBe('foreign');
    expect(a.rosterState()).toBe('foreign');
    expect((await a.current()).entries).toEqual(mine);
    expect((await a.browsers()).some((b) => b.me)).toBe(true);
    // Nor is it written over: the account's roster changes only by entries that extend it.
    await expect(a.addBrowser(await newPub(), await newBox())).rejects.toThrow();
    expect((await a.current()).entries).toEqual(mine);
  });

  it('forget is judged by what extends this browser chain: a forged roster without it is no removal, and nothing is deleted', async () => {
    const { a, slot } = await account();
    slot.entries = await forgedRoster((await a.current()).root);
    expect((await a.forget(0)).out).toBe('failed');
    expect((await a.current()).seq).toBe(1);
  });

  it('forget while the account roster is foreign: nothing deleted, said so, and it works once the roster is back', async () => {
    // Both with another member, and as the last one, where nothing else would stop the delete.
    for (const last of [false, true]) {
      const { a, slot, bid } = await account();
      if (last) await a.removeBrowser(bid.dk);
      const seq = (await a.current()).seq;
      const real = [...slot.entries];
      slot.entries = await forgedRoster((await a.current()).root);
      expect(await a.sync()).toBe('foreign');
      expect((await a.forget(0)).out).toBe('failed');
      expect((await a.current()).seq).toBe(seq);
      slot.entries = real;
      expect(await a.sync()).toBe('ok');
      expect((await a.forget(0)).out).toBe(last ? 'kept' : 'removed');
    }
  });

  it('two browsers writing at once: both entries are stored, one after the other, and neither is lost', async () => {
    const { a, b, slot } = await account();
    const [x, y] = [await newPub(), await newPub()];
    await Promise.all([a.addBrowser(x, await newBox()), b.addBrowser(y, await newBox())]);
    const h = await verifyRoster(slot.entries);
    const on = (k: Uint8Array) => h.members.some((m) => toHex(m.sig) === toHex(k));
    expect(on(x) && on(y)).toBe(true);
    expect(await a.sync()).toBe('ok');
    expect(await b.sync()).toBe('ok');
    expect((await a.current()).entries).toEqual(slot.entries);
    expect((await b.current()).entries).toEqual(slot.entries);
  });

  // b, a stolen browser, writes before each of a's writes; racing fewer times than a retries, the
  // removal lands; racing every time, a is told it did not, and keeps nothing it did not store.
  for (const races of [WRITE_TRIES - 1, WRITE_TRIES]) {
    it(`a stolen browser writing ahead of the removal ${races} times: ${races < WRITE_TRIES ? 'removed' : 'not stored, and said so'}`, async () => {
      const { aStore, b, bid, slot } = await account();
      let left = races;
      const raced: RosterSlot = {
        roster: () => slot.roster(),
        putRoster: async (v, e) => {
          if (left > 0) {
            left--;
            await b.addBrowser(await newPub(), await newBox());
          }
          return slot.putRoster(v, e);
        },
      };
      const a = new Device('u_1', aStore, { suffix: 'u.lem.test', locks: null, slot: raced });
      const removal = a.removeBrowser(bid.dk);
      if (races < WRITE_TRIES) {
        await removal;
        const h = await verifyRoster(slot.entries);
        expect(h.members.some((m) => toHex(m.dk) === toHex(bid.dk))).toBe(false);
        expect(await b.sync()).toBe('removed');
        await expect(b.addBrowser(await newPub(), await newBox())).rejects.toThrow();
      } else {
        await expect(removal).rejects.toBeInstanceOf(RosterNotStored);
        const held = await verifyRoster((await a.current()).entries);
        expect(held.members.some((m) => toHex(m.dk) === toHex(bid.dk))).toBe(true);
      }
    });
  }

  it('70 entries after a removal, its entry trimmed away, a machine not reached since still shows as unconfirmed', async () => {
    const { a, bid } = await account();
    const pin = (n: number) => ({
      pub: encodeBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      key_version: 1,
      hostname: `h${n}`,
    });
    await a.pinMachine('m_0', pin(0));
    await a.removeBrowser(bid.dk);
    for (let i = 1; i <= 70; i++) await a.pinMachine(`m_${i}`, pin(i));
    const id = await a.current();
    expect(id.entries.some((t) => parseEntry(t).op === 'remove')).toBe(false);
    const st = must(await a.removal());
    expect(st.fingerprint).toBeNull();
    expect(st.machines.find((m) => m.machineId === 'm_0')).toMatchObject({ confirmed: false, other: false });
  });

  it('a slot holding a chain no browser of the account continues: restored, after a fresh sign-in, and the other browser follows', async () => {
    const { a, b, slot } = await account();
    slot.entries = await forgedRoster((await a.current()).root);
    expect(await a.sync()).toBe('foreign');
    expect(await a.canRestore()).toBe(true);
    await expect(a.restore()).rejects.toBeInstanceOf(StepUpNeeded);
    expect(a.rosterState()).toBe('foreign');
    slot.fresh = true;
    expect(await a.restore()).toBe('ok');
    expect(slot.entries).toEqual((await a.current()).entries);
    expect(await b.sync()).toBe('ok');
    expect(await a.canRestore()).toBe(false);
  });

  it('an empty slot under a chain that starts at a checkpoint: restored the same way', async () => {
    const { a, bid, slot } = await account();
    await a.removeBrowser(bid.dk);
    for (let i = 1; i <= 70; i++)
      await a.pinMachine(`m_${i}`, {
        pub: encodeBase64Url(crypto.getRandomValues(new Uint8Array(32))),
        key_version: 1,
        hostname: `h${i}`,
      });
    const id = await a.current();
    expect(parseEntry(must(id.entries[0])).seq).toBeGreaterThan(0);
    slot.entries = [];
    expect(await a.sync()).toBe('foreign');
    slot.fresh = true;
    expect(await a.restore()).toBe('ok');
    expect(slot.entries).toEqual(id.entries);
  });

  it('a browser never linked offers no restore: the slot is not its to write', async () => {
    const slot = slotOf();
    const lone = new Device('u_1', new MemoryDeviceStore(), { suffix: 'u.lem.test', locks: null, slot });
    const id = await lone.identity();
    slot.entries = await forgedRoster(id.root);
    slot.fresh = true;
    await lone.sync();
    expect(await lone.canRestore()).toBe(false);
    await lone.restore();
    expect(slot.entries).not.toEqual(id.entries);
  });

  it('a removal retried after a lost race costs one signature, not a box per member: measured', async () => {
    const { a, aStore, bid, slot } = await account();
    for (let i = 0; i < 6; i++) await a.addBrowser(await newPub(), await newBox());
    let puts = 0;
    let first = 0;
    let last = 0;
    const timed: RosterSlot = {
      roster: () => slot.roster(),
      putRoster: (v, e) => {
        const now = performance.now();
        if (puts === 0) first = now;
        last = now;
        puts++;
        // Every try but the last is lost to another write.
        return puts < WRITE_TRIES
          ? Promise.resolve({ kind: 'conflict', version: v, entries: [] })
          : slot.putRoster(v, e);
      },
    };
    const d = new Device('u_1', aStore, { suffix: 'u.lem.test', locks: null, slot: timed });
    await d.removeBrowser(bid.dk);
    const perTry = (last - first) / (WRITE_TRIES - 1);
    console.info(`a removal's retry, 8 members, in process: ${perTry.toFixed(1)} ms`);
    expect(puts).toBe(WRITE_TRIES);
  });
});
