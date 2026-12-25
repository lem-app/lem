// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { beforeEach, describe, expect, it } from 'vitest';
import type { LockReport } from '@/api/types';
import type { OwnChain } from './chain';
import { Machines, type Of, type Question, type Seen } from './machines';
import { sharesIn } from './report';
import type { KnownMachine } from './store';

const bytes = (n: number) => Uint8Array.of(n);
const [OURS, ANOTHER, GIVEN_UP, OFF] = [bytes(1), bytes(2), bytes(3), bytes(4)];
const chain = (lockId: Uint8Array, locked: boolean, ...heads: number[]) =>
  ({ state: { lockId, locked }, heads: heads.map(bytes) }) as unknown as OwnChain;

const [ITS, LIAR] = [10, 11];
const seen = (state: LockReport['state'], key = ITS): Seen => ({
  machineKey: bytes(key),
  keyVersion: 1,
  report: { state } as LockReport,
  changes: [],
  from: 0,
  at: 5,
  told: sharesIn(undefined),
});
const pin = (machineId: string, m: Partial<KnownMachine> = {}): KnownMachine => ({
  account: 'u_1',
  machineId,
  machineKey: bytes(ITS),
  keyVersion: 1,
  lockKey: null,
  state: 'on',
  lockId: OURS,
  head: bytes(22),
  at: 1,
  ...m,
});

let kept: { chain: OwnChain | null; ended: OwnChain[] };
let machines: Machines;

beforeEach(() => {
  kept = {
    chain: chain(OURS, true, 21, 22),
    ended: [chain(GIVEN_UP, true, 31), chain(OFF, false, 41, 42)],
  };
  machines = new Machines(() => kept);
});

describe('where a machine stands', () => {
  it.each([
    ['locked', {}],
    ['behind', { head: bytes(21) }],
    ['fork', { head: bytes(29) }],
    ['joining', { state: 'joining' }],
    ['unlocked', { state: 'off' }],
    ['never', { state: 'off', lockId: null }],
    ['never', { state: 'off', lockId: ANOTHER }],
    ['other', { lockId: ANOTHER }],
    ['fork', { lockId: GIVEN_UP, head: bytes(31) }],
    ['behind', { lockId: OFF, head: bytes(41) }],
    ['fork', { lockId: OFF, head: bytes(49) }],
    ['unreadable', { state: 'unreadable' }],
    ['unwritable', { state: 'unwritable' }],
    ['unknown', { at: 0 }],
  ] as const)('is "%s" by what it last signed: %o', (where, m) => {
    machines.pin(pin('a', m));
    expect([machines.placed('a'), machines.where('a')]).toEqual([where, where]);
  });

  it('is by its own last word, and "identity" where another key answered since', () => {
    machines.pin(pin('a'));
    machines.hear('a', seen('off', LIAR));
    expect([machines.placed('a'), machines.where('a')]).toEqual(['locked', 'identity']);
    expect([machines.believed('a'), machines.trusted('a')]).toEqual([false, false]);
    machines.hear('a', seen('on'));
    expect([machines.where('a'), machines.believed('a'), machines.trusted('a')]).toEqual([
      'locked',
      true,
      true,
    ]);
  });

  it('is by the first key it is seen with, where it has no pin', () => {
    expect(machines.where('a')).toBe('unknown');
    machines.hear('a', seen('off'));
    expect([machines.where('a'), machines.placed('a')]).toEqual(['never', 'unknown']);
    machines.hear('a', seen('on'));
    expect([machines.where('a'), machines.trusted('a'), machines.believed('a')]).toEqual([
      'other',
      true,
      false,
    ]);
  });

  it('is by the lock kept now, and not by the one that was kept when it signed', () => {
    machines.pin(pin('a'));
    kept.chain = null;
    expect(machines.where('a')).toBe('other');
  });
});

describe('the record of a machine', () => {
  it('keeps what the control plane says apart from what the machine said', () => {
    expect(machines.isAway('b')).toBe(false);
    machines.setOnline(['a', 'b']);
    machines.setListed(['a']);
    machines.setAnswered('a', true);
    machines.setAnswered('b', false);
    machines.setOutdated('b', true);
    machines.away(new Set(['a']));
    expect(machines.at('a')).toMatchObject({ online: true, listed: true, answered: true });
    expect(machines.at('b')).toMatchObject({ online: false, listed: false, answered: null, outdated: false });
    expect([machines.isAway('a'), machines.isAway('b')]).toEqual([false, true]);
  });

  it('has only what the control plane says of it, once it is forgotten', () => {
    machines.setOnline(['a']);
    machines.setListed(['a']);
    machines.pin(pin('a'));
    machines.hear('a', seen('on'));
    machines.setAnswered('a', true);
    machines.setAsked('a', 7);
    machines.setOutdated('a', true);
    machines.show('a', seen('on'), ANOTHER);
    machines.forget('a');
    expect(machines.at('a')).toMatchObject({ pin: null, heard: null, answered: null });
    expect(machines.at('a')).toMatchObject({ askedAt: null, outdated: false, showed: [] });
    expect(machines.at('a')).toMatchObject({ online: true, listed: true });
  });

  it('has the lock it showed last under each key, until it is off under that key', () => {
    machines.show('a', seen('on'), ANOTHER);
    machines.show('a', seen('on', LIAR), GIVEN_UP);
    machines.show('a', seen('off'), null);
    expect([machines.shows(ANOTHER), machines.shows(GIVEN_UP)]).toEqual([false, true]);
    machines.show('a', seen('on', LIAR), OFF);
    expect([machines.shows(GIVEN_UP), machines.shows(OFF)]).toEqual([false, true]);
    machines.showNone();
    expect(machines.shows(OFF)).toBe(false);
  });

  it('loses its pin where the store has it no more, and what was heard stays', () => {
    machines.pin(pin('a'));
    machines.hear('a', seen('on'));
    machines.load([pin('b')]);
    expect(machines.at('a')).toMatchObject({ pin: null, heard: seen('on') });
    expect(machines.at('b').pin).toEqual(pin('b'));
    machines.close();
    expect([machines.at('a').heard, machines.at('b').pin]).toEqual([null, null]);
  });
});

describe('the machines that are asked', () => {
  const of = (o: Of) => machines.which({ of: o, by: 'held', silent: 'yes', tooOld: 'yes' }, () => true);

  it('come in the order in which each got what it is asked by', () => {
    machines.setOnline(['d', 'c', 'b', 'a']);
    machines.setListed(['c', 'a', 'd']);
    machines.load([pin('b'), pin('c')]);
    machines.hear('d', seen('on'));
    machines.setAnswered('a', true);
    machines.hear('a', seen('on'));
    machines.setAnswered('d', true);
    machines.hear('d', seen('off'));
    machines.pin(pin('a'));
    machines.pin(pin('b'));
    expect(of('known')).toEqual(['b', 'c', 'a']);
    expect(of('listed')).toEqual(['c', 'a', 'd']);
    expect(of('online')).toEqual(['d', 'c', 'b', 'a']);
    expect(of('heard')).toEqual(['d', 'a']);
    expect(of('known or listed')).toEqual(['b', 'c', 'a', 'd']);
    expect(of('known or online')).toEqual(['b', 'c', 'a', 'd']);
    expect(of('known or answered')).toEqual(['b', 'c', 'a', 'd']);
    expect(of(['x', 'a'])).toEqual(['x', 'a']);
    machines.load([pin('c'), pin('b')]);
    expect(of('known')).toEqual(['c', 'b']);
  });

  it('are the known ones only where the list is empty, or there is none', () => {
    machines.pin(pin('a'));
    expect(of('listed, else known')).toEqual(['a']);
    machines.setListed([]);
    expect(of('listed, else known')).toEqual(['a']);
    machines.setListed(['b']);
    expect(of('listed, else known')).toEqual(['b']);
  });

  it('are asked no further than the first that settles it', () => {
    for (const id of ['a', 'b', 'c']) machines.pin(pin(id));
    const asked: string[] = [];
    const q: Question = {
      of: 'known',
      by: 'last',
      silent: 'no',
      tooOld: 'no',
      nobody: false,
      list: 'not needed',
    };
    const isB = ({ id }: { id: string }) => (asked.push(id), id === 'b');
    expect([machines.some(q, isB), asked.splice(0)]).toEqual([true, ['a', 'b']]);
    expect([machines.all(q, isB), asked.splice(0)]).toEqual([false, ['a']]);
    expect([machines.which(q, isB), asked]).toEqual([['b'], ['a', 'b', 'c']]);
  });
});
