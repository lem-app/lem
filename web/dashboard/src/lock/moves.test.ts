// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { LockTake } from '@/api/types';
import { LockedMachine } from '@/test-lock';

interface Move {
  take?: LockTake;
  start?: { args: { lock_id: string; head: string; genesis: string }; shown: string };
  off_by_hand?: true;
  join?: { lock_id: string; head: string };
  then: {
    refused?: string;
    state: string;
    lock_id?: string;
    head?: string;
    seq?: number;
    new_key?: true;
    named?: true;
  };
}

const { machine, account_id, cases } = JSON.parse(
  readFileSync(new URL('../../../../protocol/vectors/lock-moves-v1.json', import.meta.url), 'utf8'),
) as {
  machine: { cp_origin: string; machine_id: string; key_version: number };
  account_id: string;
  cases: { id: string; moves: Move[] }[];
};

async function make(m: LockedMachine, { take, start, off_by_hand, join }: Move): Promise<string | undefined> {
  if (take !== undefined) return m.take(take);
  if (start !== undefined)
    return (await m.start(start.args, decodeBase64Url(start.shown))) ? undefined : 'no';
  if (off_by_hand) await m.unlock();
  if (join !== undefined) {
    m.waits = { lockId: decodeBase64Url(join.lock_id), head: decodeBase64Url(join.head) };
    m.state = 'joining';
  }
  return undefined;
}

// What the engine's gate does with each is written there by internal/engine/gate/moves_test.go. Every test
// of a page of Lock is only as good as this machine.
describe('the machine of these tests moves as the engine does (protocol/vectors/lock-moves-v1.json)', () => {
  it.each(cases.map((c) => [c.id, c] as const))('%s', async (_, c) => {
    const m = await LockedMachine.make(machine.machine_id, {
      cpOrigin: machine.cp_origin,
      accountId: account_id,
      keyVersion: machine.key_version,
    });
    for (const [i, move] of c.moves.entries()) {
      const key = encodeBase64Url(m.lockKey);
      const refused = await make(m, move);
      const { state, lock_id, head, seq } = m.report(0);
      const said = { refused, state, lock_id, head, seq };
      const kept = { new_key: encodeBase64Url(m.lockKey) !== key, named: m.namesKey !== null };
      expect({ ...said, ...kept }, `move ${i + 1}`).toEqual({
        refused: undefined,
        lock_id: undefined,
        head: undefined,
        seq: undefined,
        new_key: false,
        named: false,
        ...move.then,
      });
    }
  });
});
