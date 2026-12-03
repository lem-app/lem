// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

import { describe, expect, it } from 'vitest';
import { app, machine, terminal } from '@/test-utils';
import { canOpen } from './open-resource';
import { machineUp, resourceStatus, upFirst } from './resource-status';

const NOW = 1_000_000_000_000;
const HOUR = 3600_000;
const UP = machine('m_a', 'alpha');
const DOWN = machine('m_b', 'beta', { online: false, last_seen: NOW - 3 * HOUR });
const NEVER = machine('m_c', 'gamma', { online: false });
const REMOVED = machine('m_x', 'old', { status: 'revoked', online: false, last_seen: NOW - 50 * HOUR });

describe('resourceStatus', () => {
  it('on a machine that is up: the item as it reports itself', () => {
    expect(resourceStatus(UP, terminal('t', 't'), NOW)).toEqual({
      tone: 'green',
      text: 'running',
      pulse: false,
    });
    expect(resourceStatus(UP, terminal('t', 't', { state: 'starting' }), NOW)).toEqual({
      tone: 'amber',
      text: 'starting',
      pulse: true,
    });
    expect(resourceStatus(UP, app('a', 'a', 1), NOW)).toEqual({
      tone: 'green',
      text: 'reachable',
      pulse: false,
    });
    expect(resourceStatus(UP, app('a', 'a', 1, { published: false }), NOW).text).toBe('not connected');
  });

  it('on an offline machine: "machine offline", grey and still, and what it last reported', () => {
    expect(resourceStatus(DOWN, terminal('t', 't', { state: 'starting' }), NOW)).toEqual({
      tone: 'grey',
      text: 'machine offline',
      pulse: false,
      detail: 'was starting · last seen 3 h ago',
    });
    expect(resourceStatus(DOWN, app('a', 'a', 1), NOW).detail).toBe('was reachable · last seen 3 h ago');
    expect(resourceStatus(DOWN, app('a', 'a', 1, { reachability: 'unreachable' }), NOW).detail).toBe(
      'was not reachable · last seen 3 h ago',
    );
    expect(resourceStatus(DOWN, terminal('t', 't', { state: 'exited' }), NOW).detail).toBe(
      'had exited · last seen 3 h ago',
    );
    // Never seen: no "last seen".
    expect(resourceStatus(NEVER, terminal('t', 't'), NOW).detail).toBe('was running');
  });

  it('on a removed machine: "machine removed", likewise', () => {
    expect(resourceStatus(REMOVED, terminal('t', 't'), NOW)).toEqual({
      tone: 'grey',
      text: 'machine removed',
      pulse: false,
      detail: 'was running · last seen 2 d ago',
    });
  });
});

describe('canOpen', () => {
  it('a running terminal or a connected app, on a machine that is active and online', () => {
    expect(canOpen(UP, terminal('t', 't'))).toBe(true);
    expect(canOpen(UP, app('a', 'a', 1))).toBe(true);
    expect(canOpen(UP, terminal('t', 't', { state: 'exited' }))).toBe(false);
    expect(canOpen(UP, app('a', 'a', 1, { published: false }))).toBe(false);
    for (const m of [DOWN, NEVER, REMOVED, machine('m_y', 'y', { status: 'revoked' })]) {
      expect(machineUp(m)).toBe(false);
      expect(canOpen(m, terminal('t', 't'))).toBe(false);
      expect(canOpen(m, app('a', 'a', 1))).toBe(false);
    }
  });
});

describe('upFirst', () => {
  it('those on a machine that is up first, in order otherwise', () => {
    const e = (machine: typeof UP, n: number) => ({ machine, n });
    expect(upFirst([e(DOWN, 1), e(UP, 2), e(REMOVED, 3), e(UP, 4), e(NEVER, 5)]).map((x) => x.n)).toEqual([
      2, 4, 1, 3, 5,
    ]);
  });
});
