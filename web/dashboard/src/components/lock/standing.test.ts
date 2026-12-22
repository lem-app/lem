// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { describe, expect, it } from 'vitest';
import type { LockView, MachineView } from '@/lock/keeper';
import { ALPHA, at, BETA, known } from '@/test-lock-screens';
import { passkeyName } from './passkey-name';
import { lockRows, lockTitle, offTitle } from './standing';

describe('The heading', () => {
  const rows = (v: Pick<LockView, 'machines'>, m = [ALPHA, BETA]) => lockRows(v, m);

  it('says on or off only if every machine is', () => {
    const both = (m_b: MachineView) => rows(known({ m_a: at('locked'), m_b }));
    expect(lockTitle(both(at('locked')))).toBe('Lock is on');
    expect(lockTitle(both(at('unlocked')))).toBe('Locked on 1 of 2 machines');
    expect(lockTitle(both(at('offline')))).toBe('Locked on 1 of 2 machines');
    expect(lockTitle([])).toBe('Locked on 0 of 0 machines');
    const off = (m_b: MachineView) => offTitle(rows(known({ m_a: at('unlocked'), m_b })));
    expect(off(at('unlocked', { off: false })), 'too old for Lock').toBe('Lock is off');
    // It signed for the end, and has gone offline since.
    expect(off(at('offline', { off: true }))).toBe('Lock is off');
    for (const m of [at('locked'), at('offline')])
      expect(off(m), m.stands).toBe('Lock is off on 1 of 2 machines');
  });

  it('counts a machine that the control plane leaves off its list, or calls removed', () => {
    const v = known({ m_a: at('locked'), m_b: at('unlocked') });
    expect(lockTitle(rows(v, [ALPHA]))).toBe('Locked on 1 of 2 machines');
    expect(lockTitle(rows(v, [ALPHA, { ...BETA, status: 'revoked' }]))).toBe('Locked on 1 of 2 machines');
    expect(rows(v, [ALPHA])[1]?.name).toBe('Not in your list (m_b)');
    expect(rows(v, [ALPHA, { ...BETA, status: 'revoked' }])[1]?.name).toBe('beta');
    // One it never met and that is removed is nobody's.
    expect(lockTitle(rows(known({ m_a: at('locked') }), [ALPHA, { ...BETA, status: 'revoked' }]))).toBe(
      'Lock is on',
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
