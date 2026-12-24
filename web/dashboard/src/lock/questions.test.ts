// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

/** What each question makes of a machine that is silent, that another key answers for or that is too old, and of
 * nobody to ask. */

import { describe, expect, it } from 'vitest';
import type { LockReport } from '@/api/types';
import type { OwnChain } from './chain';
import { Machines, type Question, type Seen, type Which } from './machines';
import * as q from './questions';
import { sharesIn } from './report';
import type { KnownMachine } from './store';

const bytes = (n: number) => Uint8Array.of(n);
const [ITS, LIAR] = [10, 11];
const lock = { state: { lockId: bytes(1), locked: true }, heads: [bytes(2)] } as unknown as OwnChain;

const pin = (machineId: string, at = 1): KnownMachine => ({
  account: 'u_1',
  machineId,
  machineKey: bytes(ITS),
  keyVersion: 1,
  lockKey: null,
  state: 'on',
  lockId: bytes(1),
  head: bytes(2),
  at,
});
const seen = (key = ITS): Seen => ({
  machineKey: bytes(key),
  keyVersion: 1,
  report: { state: 'on' } as LockReport,
  changes: [],
  from: 0,
  at: 5,
  told: sharesIn(undefined),
});

/** A machine that is known, listed and online, and what became of it on this visit. */
const MACHINES = {
  answers: (m: Machines) => (m.pin(pin('m')), m.hear('m', seen()), m.setAnswered('m', true)),
  'silent since': (m: Machines) => (m.pin(pin('m')), m.hear('m', seen()), m.setAnswered('m', false)),
  silent: (m: Machines) => (m.pin(pin('m')), m.setAnswered('m', false)),
  'another key': (m: Machines) => (m.pin(pin('m')), m.hear('m', seen(LIAR)), m.setAnswered('m', true)),
  'never heard': (m: Machines) => m.pin(pin('m', 0)),
  'too old': (m: Machines) => (m.pin(pin('m', 0)), m.setAnswered('m', false), m.setOutdated('m', true)),
  'old since': (m: Machines) => (m.pin(pin('m')), m.setAnswered('m', false), m.setOutdated('m', true)),
};
type Case = keyof typeof MACHINES;

function world(...cases: Case[]): Machines {
  const m = new Machines(() => ({ chain: lock, ended: [] }));
  m.setListed(['m']);
  m.setOnline(['m']);
  for (const c of cases) MACHINES[c](m);
  return m;
}

// asked: its word is put to the caller. yes, no: it counts as that without one. -: it does not count.
type As = 'asked' | 'yes' | 'no' | '-';

function counts(question: Which, c: Case): As {
  const m = world(c);
  let asked = false;
  const is = m.which(question, () => (asked = true)).length > 0;
  if (asked) return 'asked';
  const alone: Question = { ...question, nobody: true, list: 'not needed' };
  const none: Question = { ...question, nobody: false, list: 'not needed' };
  if (m.all(alone, () => false) !== m.all(none, () => false)) return '-';
  return is ? 'yes' : 'no';
}

const CASES = Object.keys(MACHINES) as Case[];
const TABLE: [string, Which, ...As[]][] = [
  // answers, silent since, silent, another key, never heard, too old, old since
  ['OVER', q.OVER, 'asked', 'asked', 'asked', 'asked', 'no', 'no', 'asked'],
  ['REPLACED', q.REPLACED, 'asked', 'asked', 'asked', 'asked', '-', '-', 'asked'],
  ['NOWHERE', q.NOWHERE, 'asked', 'no', 'no', 'no', 'no', 'no', 'no'],
  ['MAY_RETIRE', q.MAY_RETIRE, 'asked', '-', '-', '-', '-', '-', '-'],
  ['IN_FORCE', q.IN_FORCE, 'asked', '-', '-', '-', '-', '-', '-'],
  ['WAITS_FOR (A3)', q.WAITS_FOR, 'asked', 'asked', 'asked', 'asked', 'yes', '-', 'asked'],
  ['MAY_HAVE_NAMES (A3)', q.MAY_HAVE_NAMES, 'asked', 'asked', 'asked', 'asked', 'yes', 'yes', 'asked'],
  ['haveNoNames', q.haveNoNames(['m']), 'asked', 'no', 'no', 'no', 'no', 'no', 'no'],
  ['underLock', q.underLock(['m']), 'asked', 'asked', 'asked', 'asked', 'no', 'no', 'asked'],
  ['MADE_AND_LEFT', q.MADE_AND_LEFT, 'asked', 'no', 'no', 'no', 'no', 'no', 'no'],
  ['maybeGiven', q.maybeGiven(['m']), 'asked', 'no', 'no', 'no', 'no', 'no', 'no'],
  ['REMOVED', q.REMOVED, 'asked', 'no', 'no', 'no', 'no', 'no', 'no'],
  ['tellsNews', q.tellsNews(['m']), 'asked', 'asked', 'asked', 'asked', 'no', 'no', 'asked'],
  ['lacking, on', q.lacking(['m'], true), 'asked', 'asked', 'asked', 'asked', 'yes', 'no', 'asked'],
  ['lacking, off', q.lacking(['m'], false), 'asked', 'asked', 'asked', 'asked', 'no', 'no', 'asked'],
  ['HAS_LOCK', q.HAS_LOCK, 'asked', 'asked', 'asked', 'asked', 'no', 'no', 'asked'],
  ['UNHEARD', q.UNHEARD, 'asked', 'asked', 'asked', 'asked', 'yes', 'no', 'asked'],
  ['CHECKED', q.CHECKED, 'asked', 'asked', '-', '-', '-', '-', '-'],
  ['STILL_OURS', q.STILL_OURS, 'asked', 'asked', 'asked', 'asked', '-', '-', 'asked'],
  ['upToDate', q.upToDate(['m']), 'asked', 'no', 'no', 'no', 'no', 'no', 'no'],
  ['newEnough (A7)', q.newEnough(['m']), 'asked', 'asked', '-', 'asked', '-', '-', '-'],
  ['everyOne', q.everyOne('known'), 'asked', 'asked', 'asked', 'asked', 'yes', 'yes', 'asked'],
  ['ANSWERED_FOR', q.ANSWERED_FOR, 'asked', 'asked', '-', 'asked', '-', '-', '-'],
];

it.each(TABLE)('%s', (_, question, ...as) => {
  expect(Object.fromEntries(CASES.map((c) => [c, counts(question, c)]))).toEqual(
    Object.fromEntries(CASES.map((c, i) => [c, as[i]])),
  );
});

describe('where another key answers for a machine', () => {
  const where = (question: Which) => {
    let said;
    world('another key').which(question, (m) => ((said = [m.where, m.heard]), true));
    return said;
  };
  it('the last word is still its own, and what was heard is not', () => {
    expect(where(q.OVER)).toEqual(['locked', null]);
  });
  it('it stands nowhere, by what is held of it', () => {
    expect(where(q.HAS_LOCK)).toEqual(['identity', null]);
  });
  it('what was answered for it is that key’s', () => {
    expect(where(q.newEnough(['m']))).toEqual(['identity', seen(LIAR)]);
  });
});

describe('with nobody to ask', () => {
  const yes = () => true;
  const says = (question: Question, m: Machines) => [m.all(question, yes), m.some(question, yes)];
  const empty = () => new Machines(() => ({ chain: lock, ended: [] }));
  const listed = () => {
    const m = empty();
    m.setListed([]);
    return m;
  };
  it.each([
    ['OVER', q.OVER, false, false],
    ['REPLACED', q.REPLACED, false, false],
    ['NOWHERE', q.NOWHERE, false, false],
    ['MAY_RETIRE', q.MAY_RETIRE, false, false],
    ['IN_FORCE', q.IN_FORCE, false, false],
    ['haveNoNames', q.haveNoNames([]), false, false],
    ['MADE_AND_LEFT (A4)', q.MADE_AND_LEFT, false, true],
    ['maybeGiven (A4)', q.maybeGiven([]), false, true],
    ['REMOVED (A4)', q.REMOVED, false, false],
    ['CHECKED', q.CHECKED, false, false],
    ['STILL_OURS', q.STILL_OURS, false, false],
    ['upToDate', q.upToDate([]), false, false],
    ['newEnough', q.newEnough([]), true, true],
  ] as const)('%s: %s, with no list yet %s and with an empty one %s', (_, question, before, after) => {
    expect(says(question, empty())).toEqual([before, before]);
    expect(says(question, listed())).toEqual([after, after]);
  });

  it('a machine that only this browser knows does not stand in for the list', () => {
    const m = listed();
    MACHINES.answers(m);
    expect([q.NOWHERE, q.REMOVED, q.MADE_AND_LEFT].map((x) => m.all(x, yes))).toEqual([false, false, true]);
    m.setListed(['m']);
    expect([q.NOWHERE, q.REMOVED, q.MADE_AND_LEFT].map((x) => m.all(x, yes))).toEqual([true, true, true]);
  });
});

it.each([
  [['nothing'], false, false],
  [['its word', 'nothing'], true, false],
  [["another key's"], true, false],
  [['its word', "another key's"], true, false],
  [['its word', 'its word'], true, true],
  [[], true, true],
] as const)(
  'a look that got %o is enough: %s, and where a machine is to be added: %s',
  (told, alone, each) => {
    expect([q.heardEnough(told, false), q.heardEnough(told, true)]).toEqual([alone, each]);
  },
);
