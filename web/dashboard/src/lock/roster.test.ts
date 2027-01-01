// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { readFileSync } from 'node:fs';
import { decodeBase64Url as bytes, encodeBase64Url as b64 } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it } from 'vitest';
import { FakeAuthenticator, makeLock } from '@/test-lock';
import { extend, loadChain } from './chain';
import { importPasskey } from './assertion';
import { concat, LockError, same, text } from './codec';
import { decodeSigned } from './passkey';
import {
  decodeRoster,
  encodeRoster,
  follows,
  keyIdOf,
  rosterHead,
  rosterMachine,
  rosterUnder,
  verifyRoster,
  type Roster,
} from './roster';
import type { State } from './state';
import { challenge, decodeChange } from './statements';
import { newRoster } from './touch';

interface Fields {
  lock_id: string;
  account_id: string;
  epoch: string;
  seq: number;
  machines: { machine: string; key_version: number; alg: string; key_id: string }[] | null;
}
const corpus = JSON.parse(
  readFileSync(new URL('../../../../protocol/lock-corpus-v1.json', import.meta.url), 'utf8'),
) as {
  states: Record<string, string>;
  rosters: {
    statements: {
      id: string;
      want: string;
      fields?: Fields;
      encoding?: string;
      challenge?: string;
      head?: string;
    }[];
    cases: { id: string; state: string; held?: string; signed: string; want: string; taken: boolean }[];
  };
};

async function refusal(f: () => unknown): Promise<string> {
  try {
    await f();
  } catch (e) {
    if (e instanceof LockError) return e.code;
    throw e;
  }
  return '';
}

const read = (f: Fields): Roster => ({
  lockId: bytes(f.lock_id),
  accountId: f.account_id,
  epoch: bytes(f.epoch),
  seq: f.seq,
  machines: (f.machines ?? []).map((m) => ({
    id: m.machine,
    keyVersion: m.key_version,
    alg: m.alg,
    keyId: bytes(m.key_id),
  })),
});

async function stateOf(name: string): Promise<State> {
  const b = bytes(corpus.states[name] ?? '');
  const t = decodeChange(concat(text('lem-lock-change'), b.subarray('lem-lock-state'.length)));
  for (const p of t.passkeys) await importPasskey(p);
  return t as State;
}

describe('the list of the machines in a network (protocol/lock-corpus-v1.json)', () => {
  it.each(corpus.rosters.statements.map((c) => [c.id, c] as const))('encodes %s', async (_, c) => {
    const { fields, encoding } = c;
    if (fields !== undefined) {
      let out: Uint8Array = new Uint8Array();
      expect(await refusal(() => (out = encodeRoster(read(fields))))).toBe(c.want);
      if (c.want === '') {
        expect(b64(out)).toBe(encoding);
        expect(b64(await challenge(out))).toBe(c.challenge);
        expect(b64(await rosterHead(read(fields)))).toBe(c.head);
      }
    }
    if (encoding === undefined) return;
    let back: Roster | undefined;
    const why = await refusal(() => (back = decodeRoster(bytes(encoding))));
    // The browser tells a later version from what is no list at all.
    expect(why === 'newer' ? 'kind' : why).toBe(c.want);
    if (back !== undefined) expect(b64(encodeRoster(back))).toBe(encoding);
  });

  it.each(corpus.rosters.cases.map((c) => [c.id, c] as const))('judges %s', async (_, c) => {
    const s = await stateOf(c.state);
    let taken = false;
    const why = await refusal(async () => {
      const next = await verifyRoster(s, bytes(c.signed));
      taken = c.held === undefined || follows(next, decodeRoster(bytes(c.held)));
    });
    expect(why).toBe(c.want);
    expect(taken).toBe(c.taken);
  });
});

describe('a list this browser signs', () => {
  const now = 1_800_000_000;
  const machine = (machineId: string, byte = 1) =>
    rosterMachine({ machineId, keyVersion: 1, machineKey: new Uint8Array(32).fill(byte) });

  it('is one a machine under the lock takes, in the order of the IDs, by one passkey of the set', async () => {
    const lock = await makeLock({ now });
    const chain = await loadChain(lock.lockId, lock.history);
    const signed = await newRoster(chain, 3, [await machine('m_b'), await machine('m_a')], lock.phone.touch);
    const r = await verifyRoster(chain.state, signed);
    expect(r.machines.map((m) => m.id)).toEqual(['m_a', 'm_b']);
    expect([r.seq, r.accountId, same(r.epoch, chain.state.epoch)]).toEqual([3, 'u_1', true]);
    expect(lock.phone.asked.at(-1)).toEqual([b64(lock.passkey.credentialId)]);
    expect(b64(decodeSigned(signed).credentialId)).toBe(b64(lock.passkey.credentialId));
  });

  it('is not signed with a passkey of another lock', async () => {
    const lock = await makeLock({ now });
    const other = await makeLock({ now });
    const chain = await loadChain(lock.lockId, lock.history);
    const machines = [await machine('m_a')];
    expect(await refusal(() => newRoster(chain, 1, machines, other.phone.touch))).toBe('other-passkey');
  });

  it('is asked of nobody where no machine could take it', async () => {
    const lock = await makeLock({ now });
    const chain = await loadChain(lock.lockId, lock.history);
    const phone = new FakeAuthenticator();
    const many = await Promise.all(Array.from({ length: 129 }, (_, i) => machine(`m_${1000 + i}`)));
    expect(await refusal(() => newRoster(chain, 1, many, phone.touch))).toBe('machines');
    expect(await refusal(() => newRoster(chain, 2 ** 32, many.slice(1), phone.touch))).toBe('number');
    const off = { ...chain, state: { ...chain.state, locked: false } };
    expect(await refusal(() => newRoster(off, 1, many.slice(1), phone.touch))).toBe('not-locked');
    expect(phone.touches).toBe(0);
  });

  it('names a machine by the thumbprint of RFC 8037', async () => {
    const key = bytes('11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo');
    expect(b64(await keyIdOf(key))).toBe('kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k');
  });

  it('is in the lock and the epoch that it was signed in', async () => {
    const lock = await makeLock({ now });
    const chain = await loadChain(lock.lockId, lock.history);
    const signed = await newRoster(chain, 1, [await machine('m_a')], lock.phone.touch);
    expect((await extend(chain, [])).state.epoch).toEqual(decodeRoster(decodeSigned(signed).statement).epoch);
    const next = { ...chain.state, epoch: new Uint8Array(32).fill(9) };
    expect(await refusal(() => verifyRoster(next, signed))).toBe('epoch');
    expect(rosterUnder(next, 1, []).epoch).toEqual(next.epoch);
  });
});
