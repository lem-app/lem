// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it } from 'vitest';
import {
  chainEndsAt,
  chainHashes,
  entryJson,
  entryMessage,
  extendRoster,
  parseEntry,
  RosterError,
  standing,
  verifyRoster,
} from './roster';
import { deviceVectors, fromHex, toHex } from '@/test-device';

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

  it('more than 32 entries is refused before anything is checked', async () => {
    await expect(verifyRoster(Array<string>(33).fill(R.entry_json))).rejects.toBeInstanceOf(RosterError);
  });

  it('standing: same, behind, ahead, fork, by hash', async () => {
    const one = await chainHashes([R.entry_json]);
    const two = await chainHashes([R.entry_json, R.add.entry_json]);
    const other = [fromHex('00'.repeat(32))];
    expect(standing(two, two)).toBe('same');
    expect(standing(one, two)).toBe('behind');
    expect(standing(two, one)).toBe('ahead');
    expect(standing(two, other)).toBe('fork');
  });
});
