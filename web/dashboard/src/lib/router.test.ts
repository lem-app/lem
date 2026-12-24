// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SETTINGS_PAGES, settingsPath } from './settings-pages';
import {
  backToSettings,
  canonicalWorkspace,
  machinePath,
  navigate,
  parseRoute,
  setAddress,
  settleSettings,
  useRoute,
  workspacePath,
} from './router';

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
    expect(parseRoute('/add')).toEqual({ name: 'add' });
    expect(parseRoute('/enroll')).toEqual({ name: 'not-found' });
    expect(parseRoute('/settings')).toEqual({ name: 'settings' });
  });

  it.each(SETTINGS_PAGES.map((p) => [settingsPath(p.id), p.id]))('%s is a page of Settings', (path, page) => {
    expect(parseRoute(path)).toEqual({ name: 'settings', page });
  });

  it.each(['/settings/', '/settings/nothing', '/settings/lock/', '/settings/Lock', '/settings/lock/x'])(
    '%s is none, so it is the list',
    (path) => {
      expect(parseRoute(path)).toEqual({ name: 'settings' });
    },
  );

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

describe('a workspace address', () => {
  const W = 'work_0001';
  const P = 'pane_0001';
  it('round-trips a workspace, and its open pane', () => {
    expect(parseRoute(workspacePath(W))).toEqual({ name: 'workspace', id: W });
    expect(parseRoute(workspacePath(W, P))).toEqual({ name: 'workspace', id: W, pane: P });
  });

  it.each([
    '/workspaces/',
    '/workspaces/short',
    `/workspaces/${'a'.repeat(33)}`,
    '/workspaces/my%20project',
    '/workspaces/work.0001',
    `/workspaces/${W}/`,
    `/workspaces/${W}/x`,
    `/workspaces/${W}/${P}/`,
    `/workspaces/${W}/${P}/${P}`,
  ])('%s names none, so it is Home', (path) => {
    expect(parseRoute(path)).toEqual({ name: 'home' });
  });

  it('the view asked for while it is shown adds no entry', () => {
    history.replaceState(null, '', workspacePath(W, P));
    const before = history.length;
    navigate('/workspaces');
    navigate('/workspace');
    expect(location.pathname).toBe(workspacePath(W, P));
    expect(history.length).toBe(before);
  });

  it('a browser that refuses the change is not an error', () => {
    const refuse = vi.spyOn(history, 'replaceState').mockImplementation(() => {
      throw new DOMException('too many', 'SecurityError');
    });
    expect(() => setAddress(workspacePath(W), 'replace')).not.toThrow();
    refuse.mockRestore();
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

describe('canonicalWorkspace', () => {
  it('puts the view at /workspaces, in place', () => {
    history.replaceState(null, '', '/workspace?x=1');
    const before = history.length;
    expect(canonicalWorkspace()).toBe(true);
    expect(location.pathname + location.search).toBe('/workspaces?x=1');
    expect(canonicalWorkspace()).toBe(false);
    expect(history.length).toBe(before);
    history.replaceState(null, '', '/machines');
    expect(canonicalWorkspace()).toBe(false);
    expect(location.pathname).toBe('/machines');
  });
});

describe('the address of Settings', () => {
  it.each([
    ['/settings', undefined, '/settings'],
    ['/settings?section=sharing', undefined, '/settings/sharing'],
    ['/settings/sharing?confirm=x', 'sharing', '/settings/sharing?confirm=x'],
    ['/settings/nothing?section=sharing', undefined, '/settings'],
  ] as const)('%s with the page %s is %s, in place', (address, page, want) => {
    history.replaceState(null, '', address);
    const before = history.length;
    settleSettings(page);
    expect(location.pathname + location.search).toBe(want);
    expect(history.length).toBe(before);
  });

  it('the way to the list goes back where the list was before, and forward to it otherwise', async () => {
    history.replaceState(null, '', '/settings');
    navigate('/settings/lock');
    const back = vi.spyOn(history, 'back');
    backToSettings();
    expect(back).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(location.pathname).toBe('/settings'));
    navigate('/machines');
    navigate('/settings/lock');
    const before = history.length;
    backToSettings();
    expect(back).toHaveBeenCalledTimes(1);
    expect(location.pathname).toBe('/settings');
    expect(history.length).toBe(before + 1);
    back.mockRestore();
  });
});
