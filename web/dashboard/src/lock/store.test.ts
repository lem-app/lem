// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';
import { FakeIdb } from '@/test-idb';
import {
  IdbLockStore,
  later,
  longer,
  putAway,
  replaced,
  type KeptChain,
  type KnownMachine,
  type Me,
} from './store';

const bytes = (n: number) => new Uint8Array(32).fill(n);
const chain = (lock: number, ...changes: number[]): KeptChain => ({
  account: 'u_1',
  lockId: bytes(lock),
  first: bytes(1),
  genesis: bytes(2),
  changes: changes.map(bytes),
});
const machine = (key: number, keyVersion: number): KnownMachine => ({
  account: 'u_1',
  machineId: 'mch_1',
  machineKey: bytes(key),
  keyVersion,
  lockKey: null,
  state: 'off',
  lockId: null,
  head: null,
  at: 0,
});

describe('what is kept of Lock', () => {
  it('a history is only ever made longer', () => {
    const kept = chain(1, 1, 2);
    const next = chain(1, 1, 2, 3);
    expect(longer(null, kept)).toBe(kept);
    expect(longer(kept, next)).toBe(next);
    for (const other of [chain(1, 1), chain(1), chain(1, 1, 3), chain(1, 1, 3, 4), chain(2, 1, 2, 3)])
      expect(longer(kept, other)).toBe(kept);
  });

  it('another lock takes its place only over the one the page knew of', () => {
    const kept = chain(1, 1);
    const next = chain(2);
    expect(replaced(null, next, null)).toBe(next);
    expect(replaced(kept, next, bytes(1))).toBe(next);
    for (const over of [null, bytes(2), bytes(3)]) expect(replaced(kept, next, over)).toBe(kept);
    // The same lock again: as ever, only a longer history.
    expect(replaced(kept, chain(1), bytes(1))).toBe(kept);
  });

  it("a machine's key only ever gives way to a later one", () => {
    const kept = machine(1, 2);
    for (const next of [machine(1, 2), machine(2, 3), machine(1, 3)]) expect(later(kept, next)).toBe(next);
    for (const next of [machine(2, 2), machine(2, 1), machine(1, 1)]) expect(later(kept, next)).toBe(kept);
  });

  it('what a person vouched for stays with the same key, and goes with it', () => {
    const [first, second] = [bytes(7), bytes(8)];
    const kept = { ...machine(1, 2), vouched: true, begun: first };
    expect(later(kept, machine(1, 2))).toEqual(kept);
    expect(later(kept, { ...machine(1, 2), begun: second })).toEqual({ ...kept, begun: second });
    expect(later(kept, machine(2, 3))).toEqual(machine(2, 3));
  });

  it('a lock that was put away is there once, and the oldest go first', () => {
    let ended: KeptChain[] = [];
    for (let i = 1; i <= 10; i++) ended = putAway(ended, chain(i));
    ended = putAway(ended, chain(5, 1));
    expect(ended.map((c) => c.lockId[0])).toEqual([3, 4, 6, 7, 8, 9, 10, 5]);
    expect(ended.at(-1)?.changes).toHaveLength(1);
  });

  it('is on the disk before a machine is given it: a lock, and a Change', async () => {
    const asked: unknown[] = [];
    const transaction = (_: string[], mode: string, how?: IDBTransactionOptions) => {
      asked.push([mode, how?.durability]);
      throw new Error('asked');
    };
    const open = () => {
      const r = { result: { transaction, close: () => {} }, onsuccess: () => {} };
      queueMicrotask(() => r.onsuccess());
      return r;
    };
    vi.stubGlobal('indexedDB', { open });
    const store = new IdbLockStore();
    await expect(store.replaceChain(chain(7), null)).rejects.toThrow('asked');
    await expect(store.keepPending('u_1', bytes(3), chain(7))).rejects.toThrow('asked');
    expect(asked).toEqual([
      ['readwrite', 'strict'],
      ['readwrite', 'strict'],
    ]);
  });

  it.each([false, true])(
    'of one account goes with its key and its pass, with a Change on its way: %s',
    async (waits) => {
      vi.stubGlobal('indexedDB', new FakeIdb().asFactory());
      const store = new IdbLockStore();
      const me: Me = {
        key: {} as CryptoKey,
        browserKey: bytes(5),
        pass: bytes(6),
        outs: '0',
        session: 'sd_1',
      };
      for (const account of ['u_1', 'u_2']) {
        await store.keepChain({ ...chain(1), account });
        await store.keepMe(account, me, chain(1));
      }
      if (waits) await store.keepPending('u_1', bytes(3), chain(1));
      expect(await store.forget('u_1')).toBe(waits);
      expect(await store.me('u_1')).toBeNull();
      expect(await store.chain('u_1')).toEqual(waits ? chain(1) : null);
      expect(await store.me('u_2')).toEqual(me);
      vi.unstubAllGlobals();
    },
  );
});
