// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { describe, expect, it } from 'vitest';
import type { LockView, MachineView } from '@/lock/keeper';
import { ALPHA, at, BETA, known } from '@/test-lock-screens';
import { oldPasskeyName, passkeyName } from './passkey-name';
import { lockRows, lockTitle, offTitle, standingText } from './standing';

describe('The heading', () => {
  const rows = (v: Pick<LockView, 'machines'>, m = [ALPHA, BETA]) => lockRows(v, m);

  it('says on or off only if every machine is', () => {
    const both = (m_b: MachineView) => rows(known({ m_a: at('locked'), m_b }));
    expect(lockTitle(both(at('locked')))).toBe('Lock is on');
    expect(lockTitle(both(at('unlocked')))).toBe('Locked on 1 of 2 machines');
    expect(lockTitle(both(at('offline')))).toBe('Locked on 1 of 2 machines');
    expect(lockTitle(both(at('offline', { on: true }))), 'only silent').toBe('Lock is on');
    expect(lockTitle(both(at('locked', { stuck: true })))).toBe('Locked on 1 of 2 machines');
    expect(
      lockTitle(rows(known({ m_a: at('offline', { on: true }), m_b: at('offline', { on: true }) }))),
    ).toBe('Lock is on');
    expect(lockTitle([])).toBe('Locked on 0 of 0 machines');
    const off = (m_b: MachineView) => offTitle(rows(known({ m_a: at('unlocked'), m_b })));
    expect(off(at('unlocked', { off: false })), 'too old for Lock').toBe('Lock is off');
    for (const m of [at('locked'), at('offline'), at('offline', { off: true })])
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

  it('calls a machine Locked only where it goes by the lock this browser has', () => {
    const says = (m_a: MachineView) => rows(known({ m_a })).map(standingText)[0];
    expect(says(at('locked'))).toBe('Locked');
    expect(says(at('locked', { behind: true }))).toBe('Waiting for a change');
    expect(says(at('locked', { behind: true, stuck: true }))).toBe('Cannot use your lock');
    expect(says(at('locked', { behind: true, stuck: true, split: true }))).toBe('Has different passkeys');
    expect(says(at('offline', { on: true, behind: true, stuck: true }))).toBe('Offline');
  });

  it('cleans and caps a name', () => {
    const evil = `al\u202epha\u200b\n${'x'.repeat(200)}`;
    const [row] = rows(known({}), [{ ...ALPHA, alias: evil }]);
    expect(row?.name).toBe(`alpha${'x'.repeat(59)}…`);
    expect(rows(known({}), [{ ...ALPHA, alias: '\u200b' }])[0]?.name).toBe('Unnamed machine');
  });
});

it("puts when it was made in the passkey's name", () => {
  const user = { id: 'u', issuer: 'i', name: 'Ada', email: 'a\u202eda@example.com' };
  const [one, two] = [new Date(2026, 11, 21, 9, 5), new Date(2026, 11, 21, 9, 6)].map((d) =>
    passkeyName(user, d),
  );
  expect(one).toMatch(/^ada@example\.com, .*2026.*9:05/);
  expect(one).not.toBe(two);
});

it('says that a passkey is of a lock turned off, and when, only where that is known', () => {
  const user = { id: 'u', issuer: 'i', name: 'Ada', email: 'ada@example.com' };
  const at = new Date(2026, 11, 23, 12).getTime() / 1000;
  expect(oldPasskeyName(user, at)).toMatch(/^Old: Lock turned off .*23.*2026, ada@example\.com$/);
  expect(oldPasskeyName(user, null)).toBe('Old: Lock turned off, ada@example.com');
});

it('shortens the account and never the date, to what every authenticator keeps', () => {
  const at = new Date(2026, 11, 23, 9, 5);
  for (const email of [
    `${'x'.repeat(80)}@example.com`,
    `${'é'.repeat(60)}@example.com`,
    `${'🗝'.repeat(40)}`,
  ]) {
    const user = { id: 'u', issuer: 'i', name: 'Ada', email };
    for (const name of [passkeyName(user, at), oldPasskeyName(user, at.getTime() / 1000)]) {
      expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(64);
      expect(name).toContain('…');
      expect(name).toContain('2026');
      expect(name).not.toContain('\ufffd');
    }
    expect(passkeyName(user, at)).toMatch(/9:05/);
  }
});
