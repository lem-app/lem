// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SessionsContext, useSessions } from './sessions';
import { FakeSessions, aMachine, aSession, listed } from './test-sessions';

function Shown() {
  const s = useSessions();
  return <p>{s === null ? 'off' : `${s.needYou}: ${s.sessions.map((x) => x.title).join(', ')}`}</p>;
}

describe('useSessions', () => {
  it('is null with the Agent view off', () => {
    render(<Shown />);
    expect(screen.getByText('off')).toBeTruthy();
  });

  it('has what waits longest for the user first, then working and idle, the latest first', () => {
    const a = aMachine('a');
    const b = aMachine('b');
    const source = new FakeSessions([
      [
        a,
        listed(
          aSession(a, '1', { title: 'idle', state: 'idle', since: 9 }),
          aSession(a, '2', { title: 'old', since: 1 }),
          aSession(a, '3', { title: 'asks later', state: 'blocked', since: 4 }),
        ),
      ],
      [
        b,
        listed(
          aSession(b, '1', { title: 'new', since: 5 }),
          aSession(b, '2', { title: 'asks', state: 'blocked', since: 2 }),
        ),
      ],
      [aMachine('c'), { state: 'asking' }],
    ]);
    expect(source.getSnapshot().settled).toBe(false);
    render(
      <SessionsContext.Provider value={source}>
        <Shown />
      </SessionsContext.Provider>,
    );
    expect(screen.getByText('2: asks, asks later, new, old, idle')).toBeTruthy();
    act(() => source.set([[a, { state: 'offline' }]]));
    expect(screen.getByText('0:')).toBeTruthy();
    expect(source.getSnapshot().settled).toBe(true);
  });
});
