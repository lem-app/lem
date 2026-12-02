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

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { machinePath, navigate, parseRoute, useRoute } from './router';

afterEach(() => {
  cleanup();
  history.replaceState(null, '', '/');
});

describe('parseRoute', () => {
  it('knows every page', () => {
    expect(parseRoute('/')).toEqual({ name: 'home' });
    expect(parseRoute('/apps')).toEqual({ name: 'apps' });
    expect(parseRoute('/terminals')).toEqual({ name: 'terminals' });
    expect(parseRoute('/workbench')).toEqual({ name: 'workbench' });
    expect(parseRoute('/machines')).toEqual({ name: 'machines' });
    expect(parseRoute('/machines/m_1')).toEqual({ name: 'machine', machineId: 'm_1' });
    expect(parseRoute('/enroll')).toEqual({ name: 'enroll' });
    expect(parseRoute('/settings')).toEqual({ name: 'settings' });
  });

  it('shows the old addresses as their new pages', () => {
    expect(parseRoute('/workspace')).toEqual({ name: 'workbench' });
    expect(parseRoute('/sessions')).toEqual({ name: 'settings' });
  });

  it('anything else is not found', () => {
    expect(parseRoute('/nope')).toEqual({ name: 'not-found' });
    expect(parseRoute('/machines/')).toEqual({ name: 'not-found' });
    expect(parseRoute('/machines/a/b')).toEqual({ name: 'not-found' });
    expect(parseRoute('/machines/%E0%A4%A')).toEqual({ name: 'not-found' });
    expect(parseRoute('/apps/')).toEqual({ name: 'not-found' });
  });

  it('a machine path round-trips', () => {
    expect(parseRoute(machinePath('m 1'))).toEqual({ name: 'machine', machineId: 'm 1' });
  });
});

describe('redirects', () => {
  it('an old address in the address bar is replaced, not pushed', () => {
    history.replaceState(null, '', '/workspace?x=1#y');
    const before = history.length;
    const { result } = renderHook(() => useRoute());
    expect(result.current).toEqual({ name: 'workbench' });
    expect(location.pathname).toBe('/workbench');
    expect(location.search).toBe('?x=1');
    expect(location.hash).toBe('#y');
    expect(history.length).toBe(before);
  });

  it('/sessions becomes /settings', () => {
    history.replaceState(null, '', '/sessions');
    const { result } = renderHook(() => useRoute());
    expect(result.current).toEqual({ name: 'settings' });
    expect(location.pathname).toBe('/settings');
  });

  it('navigate goes to the new address, and the route follows', () => {
    const { result } = renderHook(() => useRoute());
    expect(result.current).toEqual({ name: 'home' });
    act(() => navigate('/workspace'));
    expect(location.pathname).toBe('/workbench');
    expect(result.current).toEqual({ name: 'workbench' });
    act(() => navigate('/machines'));
    expect(result.current).toEqual({ name: 'machines' });
  });
});
