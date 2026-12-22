// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { describe, expect, it } from 'vitest';
import type { LockView } from '@/lock/keeper';
import { ALPHA, at, BETA, known } from '@/test-lock-screens';
import { passkeyName } from './passkey-name';
import { lockRows, lockTitle, offTitle, standingText } from './standing';

describe('The heading', () => {
  const rows = (v: Pick<LockView, 'machines'>, m = [ALPHA, BETA]) => lockRows(v, m);

  it('is "Lock is on" only if every machine signed that it is locked', () => {
    expect(lockTitle(rows(known({ m_a: at('locked'), m_b: at('locked') })))).toBe('Lock is on');
    for (const s of [
      'behind',
      'joining',
      'fork',
      'other',
      'never',
      'unlocked',
      'unreadable',
      'unwritable',
      'key',
      'unknown',
    ] as const)
      expect(lockTitle(rows(known({ m_a: at('locked'), m_b: at(s) }))), s).toBe('Locked on 1 of 2 machines');
    expect(lockTitle(rows(known({ m_a: at('locked') })))).toBe('Locked on 1 of 2 machines');
    expect(lockTitle([])).toBe('Locked on 0 of 0 machines');
  });

  it('counts a silent machine as neither, and never calls it plainly Locked', () => {
    const v = known({ m_a: at('locked'), m_b: at('locked', false) });
    expect(lockTitle(rows(v))).toBe('Locked on 1 of 2 machines');
    expect(rows(v).map(standingText)).toEqual([
      'Locked',
      expect.stringMatching(/^Did not answer\. Before: Locked, [^ ]+$/),
    ]);
    expect(rows(known({ m_a: at('unknown', false) }), [ALPHA]).map(standingText)).toEqual(['Did not answer']);
    expect(rows(known({ m_a: at('key', false) }), [ALPHA]).map(standingText)).toEqual(['Not verified']);
    expect(offTitle(rows(known({ m_a: at('unlocked', false), m_b: at('never', false) })))).toBe(
      'Lock is off on 1 of 2 machines',
    );
  });

  it('counts a machine that the control plane leaves off its list, or calls removed', () => {
    const v = known({ m_a: at('locked'), m_b: at('behind') });
    expect(lockTitle(rows(v, [ALPHA]))).toBe('Locked on 1 of 2 machines');
    expect(lockTitle(rows(v, [ALPHA, { ...BETA, status: 'revoked' }]))).toBe('Locked on 1 of 2 machines');
    expect(rows(v, [ALPHA])[1]?.name).toBe('Not in your list (m_b)');
    expect(rows(v, [ALPHA, { ...BETA, status: 'revoked' }])[1]?.name).toBe('beta');
    // One it never met and that is removed is nobody's.
    expect(lockTitle(rows(known({ m_a: at('locked') }), [ALPHA, { ...BETA, status: 'revoked' }]))).toBe(
      'Lock is on',
    );
  });

  it('is "Lock is off" only if every machine signed that it has none', () => {
    expect(offTitle(rows(known({ m_a: at('unlocked'), m_b: at('never') })))).toBe('Lock is off');
    for (const s of [
      'locked',
      'behind',
      'joining',
      'fork',
      'other',
      'unknown',
      'key',
      'unreadable',
      'unwritable',
    ] as const)
      expect(offTitle(rows(known({ m_a: at('unlocked'), m_b: at(s) }))), s).toBe(
        'Lock is off on 1 of 2 machines',
      );
  });

  it('cleans and caps a name', () => {
    const evil = `al\u202epha\u200b\n${'x'.repeat(200)}`;
    const [row] = rows(known({}), [{ ...ALPHA, alias: evil }]);
    expect(row?.name).toBe(`alpha${'x'.repeat(59)}…`);
    expect(rows(known({}), [{ ...ALPHA, alias: '\u200b' }])[0]?.name).toBe('Unnamed machine');
  });
});

it("puts the day in the passkey's name", () => {
  const user = { id: 'u', issuer: 'i', name: 'Ada', email: 'a\u202eda@example.com' };
  const [one, two] = [new Date(2026, 11, 21), new Date(2026, 11, 22)].map((d) => passkeyName(user, d));
  expect(one).toMatch(/^ada@example\.com, .*2026/);
  expect(one).not.toBe(two);
});
