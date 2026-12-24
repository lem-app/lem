// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

/** The one loop that hands a machine a chain, part by part, by what the machine says to each. How a page goes on
 * with real machines is in core.test.ts and every-machine.test.ts. */

import { decodeBase64Url, encodeBase64Url as b64 } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it, vi } from 'vitest';
import type { LockReport, LockTake } from '@/api/types';
import type { AskDeps } from './ask';
import type { Chain } from './chain';
import { Handover, type Lacking, type Page } from './handover';
import { Machines } from './machines';

const LONGEST = 1024 + 256;
// protocol/lock MaxSigned: no signed statement is larger.
const LARGEST = 16 * 1024 + 1023 + 1024 + 4 * 1024 + 512 + 10;

const chainOf = (n: number, size: number, first = 700): Chain =>
  ({
    first: new Uint8Array(first),
    genesis: new Uint8Array(129),
    changes: Array.from({ length: n }, (_, i) => new Uint8Array(size).fill(i)),
    heads: Array.from({ length: n + 1 }, (_, i) => Uint8Array.of(i >> 8, i & 255)),
  }) as unknown as Chain;

type Says = Partial<LockReport> | null;

/** Hands it over to a machine that says this to each part, and tells the parts. */
async function handed(
  state: 'on' | 'joining' | 'off',
  lacking: () => Lacking | null,
  says: (n: number) => Says,
) {
  const parts: LockTake[] = [];
  const hands = new Handover({} as AskDeps, new Machines(() => ({ chain: null, ended: [] })), {} as Page);
  vi.spyOn(hands, 'ask').mockImplementation(async (_, hand) => {
    if (hand === undefined) throw new Error('nothing was handed');
    parts.push(hand.take);
    // Far more than any chain has.
    if (parts.length > 2 * LONGEST) throw new Error('without end');
    const r = says(parts.length);
    return r && ({ report: { state, ...r } } as never);
  });
  const end = await hands.handOver('mch_1', () => Promise.resolve(lacking()));
  return { end, parts };
}

const to = (state: 'on' | 'joining' | 'off', head: Uint8Array | null = null) =>
  ({ state, head, keyVersion: 1, lockKey: new Uint8Array(65) }) as Lacking['to'];

/** To a machine that is off, and keeps what it is given in its memory until a start. */
const offered = (whole: Chain, says: (n: number) => Says = () => ({})) =>
  handed('off', () => ({ to: to('off'), whole, at: null }), says);

const text = (t: LockTake) =>
  (t.first?.length ?? 0) + (t.genesis?.length ?? 0) + t.changes.reduce((n, c) => n + c.length, 0);

describe('a chain that is handed over', () => {
  it('goes in order, each part at its own head, and the lock itself in the first alone', async () => {
    const whole = chainOf(150, 400);
    const { end, parts } = await offered(whole);
    expect(end).toBe('done');
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.flatMap((p) => p.changes)).toEqual(whole.changes.map(b64));
    let at = 0;
    for (const [i, p] of parts.entries()) {
      at += p.changes.length;
      expect(decodeBase64Url(p.head)).toEqual(whole.heads[at]);
      expect([p.first, p.genesis]).toEqual(
        i === 0 ? [b64(whole.first), b64(whole.genesis)] : [undefined, undefined],
      );
    }
  });

  it('is never in a part with more Changes than one may have', async () => {
    const { parts } = await offered(chainOf(150, 10));
    expect(parts.map((p) => p.changes.length)).toEqual([64, 64, 22]);
  });

  it('is never in a part with more text than a request has room for', async () => {
    const { end, parts } = await offered(chainOf(40, 3000));
    expect(end).toBe('done');
    for (const p of parts) expect(text(p)).toBeLessThanOrEqual(32_000);
  });

  it('arrives also where it is the longest there is, of Changes that no two fit in one part', async () => {
    const { end, parts } = await offered(chainOf(LONGEST, 12_100, LARGEST));
    expect(end).toBe('done');
    expect(parts).toHaveLength(LONGEST + 1);
  }, 60_000);

  it('goes on where the lock itself fills the first part, also to a machine that was added with it', async () => {
    const whole = chainOf(2, LARGEST, LARGEST);
    let n = 0;
    const lacking = () => (++n > 3 ? null : { to: to('joining', whole.heads[2]), whole, at: null });
    const added = await handed('joining', lacking, (k) => (k < 3 ? { refused: 'gap' } : { seq: 3 }));
    for (const { parts } of [added, await offered(whole)])
      expect(parts.map((p) => [p.first !== undefined, p.changes.length])).toEqual([
        [true, 0],
        [false, 1],
        [false, 1],
      ]);
  });

  it('is sealed to the key and version that the machine gave last', async () => {
    const hands = new Handover({} as AskDeps, new Machines(() => ({ chain: null, ended: [] })), {} as Page);
    const ask = vi.spyOn(hands, 'ask').mockResolvedValue(null);
    const lockKey = new Uint8Array(65).fill(7);
    const last = { ...to('off'), keyVersion: 2, lockKey };
    await hands.handOver('mch_1', () => Promise.resolve({ to: last, whole: chainOf(1, 10), at: null }));
    expect(ask.mock.calls[0]?.[1]).toMatchObject({ keyVersion: 2, lockKey });
  });

  it('goes without the lock itself to a machine that is only behind', async () => {
    const whole = chainOf(150, 400);
    let at = 0;
    const lacking = () => (at < 150 ? { to: to('on', whole.heads[at]), whole, at } : null);
    const { parts } = await handed('on', lacking, (n) => {
      at = Math.min(n * 64, 150);
      return { head: b64(there(whole.heads[at])) };
    });
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect([p.first, p.genesis]).toEqual([undefined, undefined]);
  });

  it('is what the machine lacks by then, asked before each part', async () => {
    const short = chainOf(1, 10);
    const long = chainOf(2, 10);
    let n = 0;
    const lacking = () => {
      n++;
      if (n > 2) return null;
      return { to: to('on', long.heads[n - 1] ?? null), whole: n === 1 ? short : long, at: n - 1 };
    };
    const { parts } = await handed('on', lacking, (k) => ({ head: b64(long.heads[k] ?? new Uint8Array()) }));
    expect(parts.map((p) => p.changes)).toEqual([
      [b64(new Uint8Array(10))],
      [b64(new Uint8Array(10).fill(1))],
    ]);
  });
});

describe('a machine is handed no more', () => {
  const whole = chainOf(150, 10);
  const behind = () => ({ to: to('on', whole.heads[0]), whole, at: 0 });
  const joining = () => ({ to: to('joining', whole.heads[150]), whole, at: null });

  it('once it says nothing', async () => {
    for (const lacking of [behind, joining])
      expect(await handed('on', lacking, () => null)).toMatchObject({ end: 'stopped', parts: [{}] });
    expect(await offered(whole, () => null)).toMatchObject({ end: 'stopped', parts: [{}] });
  });

  it('where it did not move, though it refused nothing', async () => {
    const head = b64(there(whole.heads[0]));
    const { end, parts } = await handed('on', behind, () => ({ head }));
    expect([end, parts.length]).toEqual(['stopped', 1]);
  });

  it('where it still waits for the lock it was added with, though it refused nothing', async () => {
    const { end, parts } = await handed('joining', joining, () => ({}));
    expect([end, parts.length]).toEqual(['stopped', 1]);
  });

  it('where it says to the very first part that one is missing', async () => {
    const { end, parts } = await offered(whole, () => ({ refused: 'gap' }));
    expect([end, parts.length]).toEqual(['stopped', 1]);
  });

  it('where it has all of it, and still says that one is missing', async () => {
    const { end, parts } = await handed('joining', joining, () => ({ refused: 'gap' }));
    expect(end).toBe('stopped');
    expect(parts.flatMap((p) => p.changes)).toHaveLength(150);
  });

  it.each(['refused', 'fork', 'unwritable'] as const)('once it says %s', async (refused) => {
    for (const [state, lacking] of [
      ['on', behind],
      ['joining', joining],
    ] as const) {
      const { end, parts } = await handed(state, lacking, () => ({
        refused,
        head: b64(Uint8Array.of(9)),
        seq: 1,
      }));
      expect([end, parts.length]).toEqual(['stopped', 1]);
    }
    const { end, parts } = await offered(whole, () => ({ refused }));
    expect([end, parts.length]).toEqual(['stopped', 1]);
  });

  it('once it says that the lock was taken off it', async () => {
    const { end, parts } = await offered(whole, () => ({ refused: 'ended' }));
    expect([end, parts.length]).toEqual(['ended', 1]);
  });
});

function there<T>(x: T | undefined): T {
  if (x === undefined) throw new Error('missing');
  return x;
}
