// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it } from 'vitest';
import { accountKeys, NOTE_PLAIN_BYTES, openBox, openNote, sealBox, sealNote, sealNoteText } from './account';
import {
  chainEndsAt,
  entryJson,
  entryMessage,
  extendRoster,
  hashedChain,
  parseEntry,
  rosterAfter,
  RosterError,
  standing,
  trimRoster,
  verifyRoster,
  type RosterHead,
} from './roster';
import { deviceVectors, fromHex, toHex } from '@/test-device';
import { rosterAckMessage } from './codec';

const R = deviceVectors.roster;

describe('roster: the shared vectors', () => {
  it('the first entry alone: one member, its head the vector hash', async () => {
    const h = await verifyRoster([R.entry_json]);
    expect(h.seq).toBe(0);
    expect(toHex(h.hash)).toBe(R.hash_hex);
    expect(toHex(h.root)).toBe(R.root_hex);
    expect(h.members.map((m) => toHex(m.dk))).toEqual([deviceVectors.device.dk_hex]);
  });

  it('a browser added: M byte for byte, the head hash, two members', async () => {
    const e = parseEntry(R.add.entry_json);
    expect(toHex(await entryMessage(e))).toBe(R.add.message_hex);
    expect(entryJson(e)).toBe(R.add.entry_json);
    const h = await verifyRoster([R.entry_json, R.add.entry_json]);
    expect(h.seq).toBe(1);
    expect(toHex(h.hash)).toBe(R.add.hash_hex);
    expect(h.members.map((m) => toHex(m.dk))).toEqual([
      deviceVectors.device.dk_hex,
      deviceVectors.other_device.dk_hex,
    ]);
    // The same, as an extension of the first entry's head.
    const first = await verifyRoster([R.entry_json]);
    expect(toHex((await extendRoster(first, [R.add.entry_json])).hash)).toBe(R.add.hash_hex);
  });

  for (const c of R.chain_refused) {
    it(`refused chain ${c.id}`, async () => {
      await expect(verifyRoster(c.entries_json)).rejects.toBeInstanceOf(RosterError);
    });
  }

  it('every offer-head case is read', () => {
    expect(R.offer_head.length).toBeGreaterThanOrEqual(5);
  });
  for (const c of R.offer_head) {
    it(`an offer's roster against the head its hp covers: ${c.id}`, async () => {
      const rh = encodeBase64Url(fromHex(c.roster_head_hex));
      expect(await chainEndsAt(c.entries_json, c.roster_seq, rh)).toBe(c.ok);
    });
  }

  for (const c of R.refused) {
    it(`refused first entry ${c.id}`, async () => {
      await expect(verifyRoster([c.entry_json])).rejects.toBeInstanceOf(RosterError);
    });
  }

  const tweak = (text: string, f: (o: Record<string, unknown>) => void) => {
    const o = JSON.parse(text) as Record<string, unknown>;
    f(o);
    return JSON.stringify(o);
  };
  const strict: [string, string][] = [
    ['an unknown member', tweak(R.add.entry_json, (o) => (o.note = 'x'))],
    ['a missing member', tweak(R.add.entry_json, (o) => delete o.boxes)],
    ['a short sig', tweak(R.add.entry_json, (o) => (o.sig = 'AAAA'))],
    ['a seq that is not an integer', tweak(R.add.entry_json, (o) => (o.seq = 1.5))],
    ['a box for someone else', tweak(R.add.entry_json, (o) => (o.boxes = [{ to: o.by, sealed: 'AAAA' }]))],
  ];
  for (const [what, text] of strict) {
    it(`refused: ${what}`, async () => {
      await expect(verifyRoster([R.entry_json, text])).rejects.toBeInstanceOf(RosterError);
    });
  }

  it('more than 64 entries is refused before anything is checked', async () => {
    await expect(verifyRoster(Array<string>(65).fill(R.entry_json))).rejects.toBeInstanceOf(RosterError);
  });

  it('standing: same, behind, ahead, fork by sequence; gap where nothing overlaps', async () => {
    const one = await hashedChain([R.entry_json]);
    const two = await hashedChain([R.entry_json, R.add.entry_json]);
    const other = [{ seq: 0, hash: fromHex('00'.repeat(32)) }];
    const later = [{ seq: 40, hash: fromHex('00'.repeat(32)) }];
    expect(standing(two, two)).toBe('same');
    expect(standing(one, two)).toBe('behind');
    expect(standing(two, one)).toBe('ahead');
    expect(standing(two, other)).toBe('fork');
    expect(standing(two, later)).toBe('gap');
    // Only the overlap is compared: a chain kept from a later entry is the same roster.
    expect(standing(two, two.slice(1))).toBe('same');
  });
});

interface Member {
  label: string;
  sig_d_hex: string;
  sig_pub_hex: string;
  dk_hex: string;
  box_d_hex: string;
  box_pub_hex: string;
}

const V = JSON.parse(
  readFileSync(resolve(process.cwd(), '../../protocol/roster-v1-vectors.json'), 'utf8'),
) as {
  root_hex: string;
  members: Member[];
  account_keys: { epoch: number; key_hex: string }[];
  chain: {
    entry_json: string;
    message_hex: string;
    hash_hex: string;
    note_plain?: string;
    boxes: { to_hex: string; epoch: number }[];
    members_after: string[];
    epoch_after: number;
  }[];
  refused: { id: string; note: string; after: number; entry_json: string }[];
  ack: {
    machine_id: string;
    kv: number;
    pn: number;
    rs: number;
    rh_hex: string;
    machine_pub_hex: string;
    message_hex: string;
    sig_hex: string;
  };
};

async function boxPair(m: Member): Promise<CryptoKeyPair | undefined> {
  if (m.box_d_hex === '') return undefined;
  const pub = fromHex(m.box_pub_hex);
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    x: encodeBase64Url(pub.slice(1, 33)),
    y: encodeBase64Url(pub.slice(33)),
    d: encodeBase64Url(fromHex(m.box_d_hex)),
  };
  const ecdh = { name: 'ECDH', namedCurve: 'P-256' } as const;
  return {
    privateKey: await crypto.subtle.importKey('jwk', jwk, ecdh, false, ['deriveBits']),
    publicKey: await crypto.subtle.importKey('raw', pub, ecdh, true, []),
  };
}

describe('roster: remove, checkpoint, machine and the account key, as the engine has them', () => {
  const root = fromHex(V.root_hex);
  const key = (epoch: number) => toHex(fromHex(must(V.account_keys.find((k) => k.epoch === epoch)).key_hex));

  it('every entry: M byte for byte, its hash, written back as signed, the members and epoch after it', async () => {
    let head: RosterHead | null = null;
    for (const c of V.chain) {
      const e = parseEntry(c.entry_json);
      expect(toHex(await entryMessage(e))).toBe(c.message_hex);
      expect(entryJson(e)).toBe(c.entry_json);
      head = head === null ? await verifyRoster([c.entry_json]) : await extendRoster(head, [c.entry_json]);
      expect(toHex(head.hash)).toBe(c.hash_hex);
      expect(head.members.map((m) => toHex(m.dk))).toEqual(c.members_after);
      expect(head.epoch).toBe(c.epoch_after);
    }
    expect(toHex((await verifyRoster(V.chain.map((c) => c.entry_json))).hash)).toBe(V.chain.at(-1)?.hash_hex);
  });

  for (const r of V.refused) {
    it(`refused: ${r.id}`, async () => {
      const head = await verifyRoster(V.chain.slice(0, r.after).map((c) => c.entry_json));
      await expect(extendRoster(head, [r.entry_json])).rejects.toBeInstanceOf(RosterError);
    });
  }

  it('each member opens the account key of every epoch it was boxed, and no other', async () => {
    const entries = V.chain.map((c) => c.entry_json);
    for (const m of V.members) {
      const box = await boxPair(m);
      const got = await accountKeys(entries, {
        dk: fromHex(m.dk_hex),
        ...(box === undefined ? {} : { box }),
      });
      const want = new Set(
        V.chain.flatMap((c) => c.boxes.filter((b) => b.to_hex === m.dk_hex).map((b) => b.epoch)),
      );
      expect([...got.keys()].sort()).toEqual([...want].sort());
      for (const [epoch, a] of got) expect(toHex(a)).toBe(key(epoch));
    }
  });

  it('every note opens under its epoch key to the plain text the engine sealed', async () => {
    for (const c of V.chain) {
      const e = parseEntry(c.entry_json);
      if (e.note === undefined) continue;
      const n = await openNote(fromHex(key(e.epoch)), root, e.seq, e.note);
      expect(n).toEqual(JSON.parse(must(c.note_plain)) as unknown);
    }
  });

  it('a box and a note sealed here open there, and not for another member or entry', async () => {
    const [a, b] = V.members;
    const pa = must(await boxPair(must(a)));
    const k = fromHex(key(0));
    const dev = { sig: fromHex(must(a).sig_pub_hex), box: fromHex(must(a).box_pub_hex) };
    const x = await sealBox(k, dev, root, 0);
    expect(toHex(await openBox(pa, x.to, x.sealed, root, 0))).toBe(toHex(k));
    await expect(openBox(pa, x.to, x.sealed, root, 1)).rejects.toThrow();
    await expect(openBox(must(await boxPair(must(b))), x.to, x.sealed, root, 0)).rejects.toThrow();
    const n = await sealNote(k, root, 7, { name: 'Pixel', at: 1 });
    expect(await openNote(k, root, 7, n)).toEqual({ name: 'Pixel', at: 1 });
    expect(await openNote(k, root, 8, n)).toBeNull();
  });

  it('notes are one size whatever the name, and a name with format characters or over 64 bytes is not one', async () => {
    const k = fromHex(key(0));
    const sizes = new Set<number>();
    for (const name of [undefined, 'a', 'Safari on iPhone', 'x'.repeat(64), '"\\'.repeat(21)]) {
      const n = await sealNote(k, root, 3, { ...(name === undefined ? {} : { name }), at: 1766300000000 });
      sizes.add(n.length);
      expect(await openNote(k, root, 3, n)).toEqual({
        ...(name === undefined ? {} : { name }),
        at: 1766300000000,
      });
    }
    expect([...sizes]).toEqual([12 + NOTE_PLAIN_BYTES + 16]);
    // Sealed by a member that does not check: read as no name.
    for (const name of ['Pixel\u202e', 'y'.repeat(65), 'Zero\u200bwidth']) {
      const text = new TextEncoder().encode(JSON.stringify({ name, at: 1 }));
      expect(await openNote(k, root, 3, await sealNoteText(k, root, 3, text))).toEqual({ at: 1 });
      expect(await openNote(k, root, 3, await sealNote(k, root, 3, { name, at: 1 }))).toEqual({ at: 1 });
    }
  });

  it('trimmed and read after a head: what a holder keeps and sends', () => {
    const entries = V.chain.map((c) => c.entry_json);
    expect(trimRoster(entries)).toEqual(entries);
    expect(rosterAfter(entries, 1)).toEqual(entries.slice(2));
    expect(rosterAfter(entries, entries.length - 1)).toBeNull();
  });
});

function must<T>(v: T | undefined | null): T {
  if (v === undefined || v === null) throw new Error('missing');
  return v;
}

// The corpus the engine runs too: both sides take and refuse exactly the same chains.
describe('the roster corpus, judged as the engine judges it', () => {
  const C = JSON.parse(
    readFileSync(resolve(process.cwd(), '../../protocol/roster-corpus-v1.json'), 'utf8'),
  ) as {
    chains: Record<string, string[]>;
    cases: { id: string; chain: string; from: number; to: number; extra: string[]; ok: boolean }[];
  };
  it('has the cases', () => {
    expect(C.cases.length).toBeGreaterThanOrEqual(80);
  });
  for (const c of C.cases) {
    it(`${c.id}: ${c.ok ? 'taken' : 'refused'}`, async () => {
      const texts = [...(C.chains[c.chain] ?? []).slice(c.from, c.to), ...c.extra];
      const taken = await verifyRoster(texts).then(
        () => true,
        () => false,
      );
      expect(taken).toBe(c.ok);
    });
  }
});

describe("a machine's acknowledgement, as the vectors have it", () => {
  it('M_ack byte for byte, and the signature verifies only over its own root and count', async () => {
    const a = V.ack;
    const root = fromHex(V.root_hex);
    const m = rosterAckMessage(a.machine_id, a.kv, a.pn, root, a.rs, fromHex(a.rh_hex));
    expect(toHex(m)).toBe(a.message_hex);
    const key = await crypto.subtle.importKey('raw', fromHex(a.machine_pub_hex), { name: 'Ed25519' }, false, [
      'verify',
    ]);
    const ok = (msg: Uint8Array) => crypto.subtle.verify({ name: 'Ed25519' }, key, fromHex(a.sig_hex), msg);
    expect(await ok(m)).toBe(true);
    const other = Uint8Array.from(root);
    other[0] = (other[0] ?? 0) ^ 1;
    expect(await ok(rosterAckMessage(a.machine_id, a.kv, a.pn, other, a.rs, fromHex(a.rh_hex)))).toBe(false);
    expect(await ok(rosterAckMessage(a.machine_id, a.kv, a.pn - 1, root, a.rs, fromHex(a.rh_hex)))).toBe(
      false,
    );
  });
});
