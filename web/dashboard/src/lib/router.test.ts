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
import { canonicalWorkspace, machinePath, navigate, parseRoute, useRoute } from './router';

afterEach(() => {
  cleanup();
  history.replaceState(null, '', '/');
});

describe('parseRoute', () => {
  it('knows every page', () => {
    expect(parseRoute('/')).toEqual({ name: 'home' });
    expect(parseRoute('/apps')).toEqual({ name: 'apps' });
    expect(parseRoute('/terminals')).toEqual({ name: 'terminals' });
    expect(parseRoute('/workspace')).toEqual({ name: 'workspace' });
    expect(parseRoute('/machines')).toEqual({ name: 'machines' });
    expect(parseRoute('/machines/m_1')).toEqual({ name: 'machine', machineId: 'm_1' });
    expect(parseRoute('/enroll')).toEqual({ name: 'enroll' });
    expect(parseRoute('/settings')).toEqual({ name: 'settings' });
  });

  it('anything else is not found', () => {
    expect(parseRoute('/nope')).toEqual({ name: 'not-found' });
    // Former addresses are not pages.
    expect(parseRoute('/sessions')).toEqual({ name: 'not-found' });
    expect(parseRoute('/machines/')).toEqual({ name: 'not-found' });
    expect(parseRoute('/machines/a/b')).toEqual({ name: 'not-found' });
    expect(parseRoute('/machines/%E0%A4%A')).toEqual({ name: 'not-found' });
    expect(parseRoute('/apps/')).toEqual({ name: 'not-found' });
  });

  it('a machine path round-trips', () => {
    expect(parseRoute(machinePath('m 1'))).toEqual({ name: 'machine', machineId: 'm 1' });
  });
});

describe('useRoute', () => {
  it('navigate pushes the address, and the route follows', () => {
    const before = history.length;
    const { result } = renderHook(() => useRoute());
    expect(result.current).toEqual({ name: 'home' });
    act(() => navigate('/settings'));
    expect(location.pathname).toBe('/settings');
    expect(result.current).toEqual({ name: 'settings' });
    expect(history.length).toBe(before + 1);
    act(() => navigate('/settings'));
    expect(history.length).toBe(before + 1);
    act(() => navigate('/machines'));
    expect(result.current).toEqual({ name: 'machines' });
  });
});

describe('canonicalWorkspace (LEM_PANES, ADR-0015 §3.5)', () => {
  it('puts the view at /workspaces with the switch on, at /workspace with it off, in place', () => {
    history.replaceState(null, '', '/workspace?x=1');
    const before = history.length;
    expect(canonicalWorkspace(true)).toBe(true);
    expect(location.pathname + location.search).toBe('/workspaces?x=1');
    expect(canonicalWorkspace(true)).toBe(false);
    expect(canonicalWorkspace(false)).toBe(true);
    expect(location.pathname).toBe('/workspace');
    expect(history.length).toBe(before);
    history.replaceState(null, '', '/machines');
    expect(canonicalWorkspace(true)).toBe(false);
    expect(location.pathname).toBe('/machines');
  });
});
