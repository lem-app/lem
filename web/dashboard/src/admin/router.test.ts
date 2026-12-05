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

import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { applyQuery, machinePath, parseRoute, title, useQuery, userPath, withQuery } from './router';

describe('admin router', () => {
  it('parses every page', () => {
    expect(parseRoute('/admin')).toEqual({ name: 'overview' });
    expect(parseRoute('/admin/')).toEqual({ name: 'overview' });
    for (const p of ['users', 'machines', 'enrollments', 'signups', 'reports', 'relay', 'audit', 'system'])
      expect(parseRoute(`/admin/${p}`).name).toBe(p);
  });

  it('parses detail pages by id, encoded or not', () => {
    expect(parseRoute('/admin/users/u_01JE')).toEqual({ name: 'user', id: 'u_01JE' });
    expect(parseRoute('/admin/machines/m_9')).toEqual({ name: 'machine', id: 'm_9' });
    expect(parseRoute(userPath('u a'))).toEqual({ name: 'user', id: 'u a' });
    expect(parseRoute(machinePath('m/x'))).toEqual({ name: 'machine', id: 'm/x' });
  });

  it('refuses what is not a page', () => {
    for (const p of [
      '/',
      '/administrator',
      '/admin/users/',
      '/admin/users/a/b',
      '/admin/nope',
      '/admin/users/%E0%A4%A',
    ])
      expect(parseRoute(p)).toEqual({ name: 'not-found' });
  });

  it('titles pages', () => {
    expect(title({ name: 'overview' })).toBe('Overview · Lem admin');
    expect(title({ name: 'audit' })).toBe('Audit log · Lem admin');
    expect(title({ name: 'reports' })).toBe('Reports · Lem admin');
    expect(title({ name: 'user', id: 'u_1' })).toBe('User u_1 · Lem admin');
  });

  it('builds and changes query strings, dropping empty values', () => {
    expect(withQuery('/admin/audit', { type: 'user.created', user: '', machine: null })).toBe(
      '/admin/audit?type=user.created',
    );
    expect(withQuery('/admin/audit', {})).toBe('/admin/audit');
    expect(applyQuery('?status=active&offset=50', { status: null })).toBe('?offset=50');
    expect(applyQuery('?a=1', { b: 2 })).toBe('?a=1&b=2');
    expect(applyQuery('?a=1', { a: '' })).toBe('');
  });
});

describe('useQuery', () => {
  afterEach(() => history.replaceState(null, '', '/'));

  it('mirrors filters in the URL and resets the offset when one changes', () => {
    history.replaceState(null, '', '/admin/users?status=active&offset=100');
    const { result } = renderHook(() => useQuery());
    expect(result.current[0].get('offset')).toBe('100');
    act(() => result.current[1]({ status: 'disabled' }));
    expect(location.search).toBe('?status=disabled');
    expect(result.current[0].get('status')).toBe('disabled');
    act(() => result.current[1]({ offset: 50 }));
    expect(location.search).toBe('?status=disabled&offset=50');
  });

  it('replaces the history entry rather than adding one per keystroke', () => {
    history.replaceState(null, '', '/admin/users');
    const before = history.length;
    const { result } = renderHook(() => useQuery());
    act(() => result.current[1]({ q: 'u_0' }));
    act(() => result.current[1]({ q: 'u_01' }));
    expect(history.length).toBe(before);
    expect(location.search).toBe('?q=u_01');
  });
});
