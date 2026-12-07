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
import type { AuditEvent } from '../api/types';
import { linkName, sortAttention } from '../components/Attention';
import { eventDetail } from '../components/Events';
import { msToUtcInput, utcInputToMs } from '../pages/Audit';
import { shownStatus } from '../pages/Enrollments';
import { resourceLine } from '../pages/Machine';
import { windowOf } from '../pages/Overview';
import { shareBadge } from '../pages/Relay';
import { offsetOf, oneOf, sortOf, sortQuery } from './paging';

const q = (s: string) => new URLSearchParams(s);

describe('list state from the URL', () => {
  it('reads offsets, falling back on anything malformed', () => {
    expect(offsetOf(q('offset=50'))).toBe(50);
    expect(offsetOf(q('offset=-1'))).toBe(0);
    expect(offsetOf(q('offset=x'))).toBe(0);
    expect(offsetOf(q('offset=99999999'))).toBe(10_000);
  });

  it('reads sorts, enumerations and the overview window', () => {
    const def = { key: 'created', order: 'desc' as const };
    expect(sortOf(q('sort=relay&order=asc'), ['created', 'relay'], def)).toEqual({
      key: 'relay',
      order: 'asc',
    });
    expect(sortOf(q('sort=drop&order=sideways'), ['created'], def)).toEqual(def);
    expect(sortQuery(def, def)).toEqual({ sort: null, order: null });
    expect(sortQuery({ key: 'relay', order: 'asc' }, def)).toEqual({ sort: 'relay', order: 'asc' });
    expect(oneOf('active', ['active', 'disabled'])).toBe('active');
    expect(oneOf('x', ['active'])).toBeNull();
    expect(windowOf(q('window=7d'))).toBe('7d');
    expect(windowOf(q('window=1y'))).toBe('24h');
  });
});

describe('page helpers', () => {
  it('orders attention worst first and names its links', () => {
    const items = [
      { level: 'info' as const, code: 'a', title: '', count: 1, link: '/admin/machines?online=0' },
      { level: 'critical' as const, code: 'b', title: '', count: 1, link: '/admin/relay' },
      { level: 'warning' as const, code: 'c', title: '', count: 1, link: '/admin/enrollments' },
    ];
    expect(sortAttention(items).map((a) => a.code)).toEqual(['b', 'c', 'a']);
    expect(linkName('/admin/machines?online=0')).toBe('Machines');
    expect(linkName('/admin/audit')).toBe('Audit log');
    expect(linkName('/admin/reports')).toBe('Reports');
  });

  it('reads audit times as UTC', () => {
    expect(utcInputToMs('2026-12-03T00:00')).toBe(Date.UTC(2026, 11, 3));
    expect(utcInputToMs('')).toBeNull();
    expect(msToUtcInput(Date.UTC(2026, 11, 3, 14, 5))).toBe('2026-12-03T14:05');
    expect(msToUtcInput(null)).toBe('');
  });

  it('shows expiry and shares', () => {
    expect(shownStatus({ status: 'pending', expired: true })).toBe('expired');
    expect(shownStatus({ status: 'confirmed', expired: true })).toBe('confirmed');
    expect(shareBadge(1.2)).toBe('over');
    expect(shareBadge(0.85)).toBe('near');
    expect(shareBadge(0.2)).toBeNull();
  });

  it('counts resources by state, never by name', () => {
    expect(resourceLine('terminal', { running: 2, exited: 1 })).toBe('3 terminals: 2 running, 1 exited');
    expect(resourceLine('app', {})).toBe('0 apps');
  });

  it('writes an event’s detail', () => {
    const e: AuditEvent = {
      id: 1,
      at_ms: 0,
      type: 'machine.renamed',
      actor_user_id: 'u_1',
      actor_email: 'user@example.com',
      tenant_id: 't_1',
      machine_id: 'm_1',
      machine_name: 'new',
      enrollment_id: '',
      session_sid: '',
      kid: '',
      entry_id: '',
      client: '',
      reason: '',
      alias: 'new',
      previous_alias: 'old',
    };
    expect(eventDetail(e)).toEqual(['“old” → “new”']);
  });
});
