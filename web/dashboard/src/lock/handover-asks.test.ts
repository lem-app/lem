// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

/** How a machine is asked: who shares an answer, what makes one whole, and which come in turn. */

import { encodeBase64Url as b64 } from '@lem/runtime/lem-protocol.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LockReport } from '@/api/types';
import { askLock, type AskDeps, type Hand } from './ask';
import type { Chain } from './chain';
import { Handover, type Page } from './handover';
import { Machines } from './machines';

vi.mock('./ask', async (real) => ({ ...(await real<typeof import('./ask')>()), askLock: vi.fn() }));

const [KEY, OTHER] = [new Uint8Array(32).fill(1), new Uint8Array(32).fill(2)];
const LOCK = new Uint8Array(32).fill(3);
const HEADS = [4, 5, 6].map((n) => new Uint8Array(32).fill(n));
const ELSEWHERE = b64(new Uint8Array(32).fill(9));
const NO_CHANGE = b64(new Uint8Array(10));
const ours = { state: { lockId: LOCK, seq: 3 }, heads: HEADS } as unknown as Chain;
const hand: Hand = { lockKey: KEY, keyVersion: 1, take: { head: '', changes: [] } };

type Part = Partial<LockReport> & { by?: Uint8Array; version?: number };

function page(chain: Chain | null = null) {
  let isOver = false;
  const p = {
    now: () => 0,
    isOver: () => isOver,
    chain: () => chain,
    roster: () => ({ seq: 0 }),
    judged: vi.fn(() => Promise.resolve()),
    sweep: vi.fn(),
    brought: vi.fn(() => Promise.resolve()),
    draw: vi.fn(),
  } satisfies Page;
  const machines = new Machines(() => ({ chain: null, ended: [] }));
  const hands = new Handover({} as AskDeps, machines, p);
  return { p, machines, hands, close: () => void (isOver = true) };
}

/** The machine says these, one to each time it is asked, and the last for good. */
function says(...parts: Part[]) {
  let n = 0;
  vi.mocked(askLock).mockImplementation(async () => {
    const { by = KEY, version = 1, ...r } = parts[Math.min(n++, parts.length - 1)] ?? {};
    return { report: { state: 'on', ...r } as LockReport, machineKey: by, keyVersion: version };
  });
}
const asked = () => vi.mocked(askLock).mock.calls.map(([, , { from }, h]) => [from, h !== undefined]);

beforeEach(() => vi.mocked(askLock).mockReset());

describe('a machine that is being asked', () => {
  it('is asked once, whoever else wants to know meanwhile', async () => {
    const { hands } = page();
    says({});
    const both = [hands.consult('mch_1'), hands.consult('mch_1')];
    expect(both[0]).toBe(both[1]);
    await Promise.all(both);
    expect(asked()).toHaveLength(1);
  });

  it('is asked anew also where the asking under way fails', async () => {
    const { hands } = page();
    says({});
    vi.mocked(askLock).mockRejectedValueOnce(new Error('busy'));
    const first = hands.consult('mch_1');
    const again = hands.anew('mch_1');
    await expect(first).rejects.toThrow('busy');
    expect(await again).toMatchObject({ report: { state: 'on' } });
  });

  it('is asked for what comes after the state kept here', async () => {
    const { hands } = page(ours);
    says({ lock_id: b64(LOCK), head: b64(HEADS[2] ?? KEY) });
    await hands.ask('mch_1');
    expect(asked()).toEqual([[3, false]]);
  });
});

describe('an answer in parts', () => {
  it('goes on from the last part, and what is handed goes with the first question alone', async () => {
    const { hands } = page();
    says({ more: true, changes: [NO_CHANGE, NO_CHANGE] }, { changes: [NO_CHANGE] });
    expect((await hands.ask('mch_1', hand))?.changes).toHaveLength(3);
    expect(asked()).toEqual([
      [0, true],
      [3, false],
    ]);
  });

  it.each([
    ['another key', { by: OTHER }],
    ['another version of its key', { version: 2 }],
  ])('is none where a part is signed by %s', async (_, by) => {
    const { hands } = page();
    says({ more: true, changes: [NO_CHANGE] }, by);
    expect(await hands.ask('mch_1')).toBeNull();
  });

  it('is none where a part brings nothing and says that there is more', async () => {
    const { hands } = page();
    says({ more: true, changes: [NO_CHANGE] }, { more: true });
    expect(await hands.ask('mch_1')).toBeNull();
    expect(asked()).toHaveLength(2);
  });
});

describe('a machine that took other Changes', () => {
  const branch = { lock_id: b64(LOCK), head: ELSEWHERE };

  it('is asked for all of them, and its refusal stays with what it says', async () => {
    const { hands } = page(ours);
    says({ ...branch, refused: 'fork' }, { ...branch, first: 'first' });
    expect((await hands.ask('mch_1'))?.report).toMatchObject({ refused: 'fork', first: 'first' });
    expect(asked().map(([from]) => from)).toEqual([3, 0]);
  });

  it('is asked for all of them also where what it told is no Change that this browser reads', async () => {
    const { hands } = page(ours);
    says({ ...branch, changes: [NO_CHANGE] });
    await hands.ask('mch_1');
    expect(asked().map(([from]) => from)).toEqual([3, 0]);
  });

  it('is not taken for another, where another key answers the second time', async () => {
    const { hands } = page(ours);
    says(branch, { ...branch, by: OTHER });
    expect((await hands.ask('mch_1'))?.machineKey).toEqual(KEY);
  });

  it('is not asked for them where it is off', async () => {
    const { hands } = page(ours);
    says({ ...branch, state: 'off' });
    await hands.ask('mch_1');
    expect(asked()).toHaveLength(1);
  });

  it('is not asked for them again while it stands where it stood', async () => {
    const { hands, machines } = page(ours);
    const head = new Uint8Array(32).fill(9);
    machines.pin({ machineId: 'mch_1', head, branch: { at: 1, head } } as never);
    says(branch);
    await hands.ask('mch_1');
    expect(asked()).toHaveLength(1);
  });
});

describe('a page that was closed while a machine was asked', () => {
  it('asks for no more parts, and makes nothing of the answer', async () => {
    const { p, hands, close } = page();
    vi.mocked(askLock).mockImplementation(async () => {
      close();
      const report = { state: 'on', more: true, changes: [NO_CHANGE] } as LockReport;
      return { report, machineKey: KEY, keyVersion: 1 };
    });
    const s = hands.consult('mch_1');
    p.draw.mockClear();
    expect(await s).toBeNull();
    expect(asked()).toHaveLength(1);
    expect([p.judged, p.sweep, p.brought, p.draw].map((f) => f.mock.calls.length)).toEqual([0, 0, 0, 0]);
  });

  it('makes nothing of a whole answer either', async () => {
    const { p, hands, close } = page();
    says({});
    p.judged.mockImplementation(async () => close());
    expect(await hands.ask('mch_1')).toBeNull();
  });
});

describe('a turn at one machine', () => {
  it('comes after the one before it, also where that failed', async () => {
    const { hands } = page();
    const failed = hands.inTurn('mch_1', () => Promise.reject(new Error('no')));
    const next = hands.inTurn('mch_1', () => Promise.resolve('next'));
    await expect(failed).rejects.toThrow('no');
    expect(await next).toBe('next');
  });

  it('is waited for by whoever comes while the one after it has begun', async () => {
    const { hands } = page();
    const done: string[] = [];
    let end = () => {};
    const first = hands.inTurn('mch_1', async () => void done.push('first'));
    const second = hands.inTurn('mch_1', async () => {
      await new Promise<void>((r) => (end = r));
      done.push('second');
    });
    await first;
    const third = hands.inTurn('mch_1', async () => void done.push('third'));
    await new Promise((r) => setImmediate(r));
    end();
    await Promise.all([second, third]);
    expect(done).toEqual(['first', 'second', 'third']);
  });
});
