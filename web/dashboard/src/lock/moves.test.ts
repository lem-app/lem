// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { LockTake } from '@/api/types';
import { extend, loadChain, type Edit, type OwnChain } from './chain';
import { concat, same, sha256, text } from './codec';
import { namesKeyId, sealLabel } from './label';
import { createdPasskey, decodeSigned } from './passkey';
import { operationMessage, signProof } from './proof';
import { MAX_LIFE, type State } from './state';
import { newChange, newPass } from './touch';
import { browserPair, FakeAuthenticator, headOf, LockedMachine, makeLock, type MadeLock } from '@/test-lock';

interface Move {
  after?: number;
  take?: LockTake;
  start?: { args: { lock_id: string; head: string; genesis: string }; shown: string; key: string };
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
    no_shares?: true;
  };
}

const vectors = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../../protocol/vectors/${name}`, import.meta.url), 'utf8'));

const { now, machine, account_id, cases } = vectors('lock-moves-v1.json') as {
  now: number;
  machine: { cp_origin: string; machine_id: string; key_version: number };
  account_id: string;
  cases: { id: string; moves: Move[] }[];
};

const lasting = (from: number) => ({ from, until: from + MAX_LIFE });

const newMachine = () =>
  LockedMachine.make(machine.machine_id, {
    cpOrigin: machine.cp_origin,
    accountId: account_id,
    keyVersion: machine.key_version,
  });

async function make(m: LockedMachine, { take, start, off_by_hand, join }: Move): Promise<string | undefined> {
  if (take !== undefined) return m.take(take);
  if (start !== undefined) {
    const { args, key, shown } = start;
    const asked = { requestHash: await sha256(text(key)), key, notAfter: (m.now() + 60) * 1000 };
    return (await m.start(args, asked, decodeBase64Url(shown))) ? undefined : 'no';
  }
  if (off_by_hand) await m.unlock();
  if (join !== undefined) {
    await m.join(decodeBase64Url(join.lock_id), decodeBase64Url(join.head));
  }
  return undefined;
}

// What the engine's gate does with each is written there by internal/engine/gate/moves_test.go. Every test
// of a page of Lock is only as good as this machine.
describe('the machine of these tests moves as the engine does (protocol/vectors/lock-moves-v1.json)', () => {
  it.each(cases.map((c) => [c.id, c] as const))('%s', async (_, c) => {
    const m = await newMachine();
    let at = now;
    m.now = () => at;
    for (const [i, move] of c.moves.entries()) {
      at += move.after ?? 0;
      const key = encodeBase64Url(m.lockKey);
      const refused = await make(m, move);
      const { state, lock_id, head, seq, shares } = m.report(0);
      const said = { refused, state, lock_id, head, seq };
      const kept = {
        new_key: encodeBase64Url(m.lockKey) !== key,
        named: m.namesKey !== null,
        no_shares: shares === undefined,
      };
      expect({ ...said, ...kept }, `move ${i + 1}`).toEqual({
        refused: undefined,
        lock_id: undefined,
        head: undefined,
        seq: undefined,
        new_key: false,
        named: false,
        no_shares: false,
        ...move.then,
      });
    }
  });
});

// In words, as internal/engine/gate/moves_seeded_test.go says them. The statements are signed here.
interface Seeded {
  a: string;
  b: string;
  moves: [string, string][];
}

type Pair = Awaited<ReturnType<typeof browserPair>>;

interface SeededLock {
  made: MadeLock;
  key: Uint8Array;
  // After each of its Changes, from the first state on.
  at: OwnChain[];
}

async function changed(l: SeededLock, letter: string, on: OwnChain, who: Pair): Promise<OwnChain> {
  const s: State = on.state;
  const edits: Record<string, () => Promise<Edit>> = {
    p: async () => {
      const options = { rp: { id: s.rpId }, user: { id: s.lockId } } as unknown;
      const next = await new FakeAuthenticator().create(options as PublicKeyCredentialCreationOptions);
      return { passkeys: [...s.passkeys, createdPasskey(next, now)] };
    },
    e: async () => ({ signOut: true }),
    n: async () => {
      const [first, ...rest] = s.passkeys;
      if (first === undefined) throw new Error('no passkey');
      const sealedName = await sealLabel(s.lockId, l.key, first, 'Mac');
      return { passkeys: [{ ...first, sealedName }, ...rest], namesKeyId: await namesKeyId(s.lockId, l.key) };
    },
    o: async () => ({ off: true }),
  };
  const edit = await edits[letter]?.();
  if (edit === undefined) throw new Error(`no Change ${letter}`);
  const holder = { accountId: account_id, browserKey: who.browserKey };
  return extend(on, [await newChange(on, edit, holder, lasting(now), l.made.phone.touch)]);
}

async function seededLock(letters: string, who: Pair): Promise<SeededLock> {
  const made = await makeLock({ accountId: account_id, now, browserKey: who.browserKey });
  const l: SeededLock = {
    made,
    key: crypto.getRandomValues(new Uint8Array(32)),
    at: [await loadChain(made.lockId, made.history)],
  };
  for (const letter of letters) l.at.push(await changed(l, letter, there(l.at.at(-1)), who));
  return l;
}

const there = <T>(x: T | undefined): T => {
  if (x === undefined) throw new Error('the case has no such thing');
  return x;
};

async function follow({ a, b, moves }: Seeded): Promise<string[]> {
  const who = await browserPair();
  const [one, two] = [await seededLock(a, who), await seededLock(b, who)];
  const before = one.at.slice(0, -1);
  const side = await changed(one, 'e', there(before.at(-1)), who);
  const locks: Record<string, SeededLock> = { a: one, b: two, f: { ...one, at: [...before, side] } };
  const m = await newMachine();
  let time = now;
  m.now = () => time;
  const told: string[] = [];
  for (const [i, [move]] of moves.entries()) {
    const words = move.split(' ');
    if (words[0]?.startsWith('+')) time += Number(words.shift());
    const [what, name = '', n, to] = words;
    const has = (word: string) => words.includes(word);
    const l = locks[name];
    const head = (at: number) =>
      headOf(there(l?.at[has('head') ? Number(words[words.indexOf('head') + 1]) : at]));
    const lockKey = m.lockKey;
    let refused: string | undefined;
    if (what === 'hand') await m.unlock();
    else if (l === undefined) throw new Error(`no lock in ${move}`);
    else if (what === 'join') await m.join(l.made.lockId, head(Number(n)));
    else if (what === 'take') {
      const { first, genesis, changes } = there(l.at.at(-1));
      refused = await m.take({
        head: encodeBase64Url(head(Number(to))),
        changes: changes.slice(Number(n), Number(to)).map(encodeBase64Url),
        ...(has('first') ? { first: encodeBase64Url(first), genesis: encodeBase64Url(genesis) } : {}),
        ...(has('key') ? { names_key: encodeBase64Url(l.key) } : {}),
      });
    } else
      refused = (await started(m, l, Number(n), head(Number(n)), has('first'), who, i)) ? undefined : 'no';
    const r = m.report(0);
    const stands = Object.entries(locks).flatMap(([k, { made, at }]) =>
      at.flatMap((c, j) =>
        r.lock_id === encodeBase64Url(made.lockId) && r.head === encodeBase64Url(headOf(c)) ? [k + j] : [],
      ),
    );
    told.push(
      [
        refused ?? 'ok',
        r.state,
        stands[0] ?? '-',
        ...(same(lockKey, m.lockKey) ? [] : ['key']),
        ...(m.namesKey === null ? [] : ['named']),
        ...(r.shares === undefined ? ['no-shares'] : []),
      ].join(' '),
    );
  }
  return told;
}

async function started(
  m: LockedMachine,
  { made, at }: SeededLock,
  n: number,
  head: Uint8Array,
  isFirst: boolean,
  who: Pair,
  i: number,
): Promise<boolean> {
  const chain = there(at[n]);
  const holder = { accountId: account_id, browserKey: who.browserKey };
  // Nobody signs a pass for a lock that is off.
  const pass =
    isFirst || !chain.state.locked
      ? chain.first
      : await newPass(chain, holder, lasting(m.now()), made.phone.touch);
  const asked = { requestHash: await sha256(text(`${i}`)), key: `op_${i}`, notAfter: (m.now() + 60) * 1000 };
  const message = await operationMessage({
    cpOrigin: machine.cp_origin,
    accountId: account_id,
    machineId: machine.machine_id,
    keyVersion: machine.key_version,
    ...asked,
    head,
    pass: decodeSigned(pass).statement,
  });
  const args = {
    lock_id: encodeBase64Url(made.lockId),
    head: encodeBase64Url(headOf(chain)),
    genesis: encodeBase64Url(chain.genesis),
  };
  return m.start(args, asked, concat(Uint8Array.of(1), head, await signProof(who.key, message), pass));
}

const seeded = vectors('lock-moves-seeded-v1.json') as Seeded[];
const SHARES = 10;

describe('the machine of these tests moves as the engine does, wherever a seed leads', () => {
  it.concurrent.each(Array.from({ length: SHARES }, (_, k) => [k]))(
    'share %i',
    { timeout: 60_000 },
    async (k) => {
      for (const [i, c] of seeded.entries()) {
        if (i % SHARES !== k) continue;
        const told = await follow(c);
        expect(
          c.moves.map(([move], j) => [move, told[j]]),
          `seed ${i + 1}, lock a ${c.a}, lock b ${c.b}`,
        ).toEqual(c.moves);
      }
    },
  );
});
