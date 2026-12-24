// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceView } from '@/components/WorkspaceView';
import type { DashboardConfig } from '@/lib/config';
import type { Layout } from '@/runtime/layout/model';
import { Workspaces } from '@/runtime/workspace';
import type { SyncHandle, SyncStatus } from '@/runtime/workspace-sync';
import { L, layoutOf, row } from '@/test-layout';
import { renderSignedIn } from '@/test-utils';
import { CFG } from '@/test-workspace';
import { FIRST_READ_MS, useWithoutWorkspace } from './sync-status';
import { WorkspaceList } from './WorkspaceList';

const NONE: Layout = { workspaces: [], panes: [] };

function View() {
  return <WorkspaceView visible without={useWithoutWorkspace()} />;
}

function setup(layout: Layout, sync?: SyncHandle) {
  const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', null);
  if (sync === undefined) ws.adoptLayout(layout);
  renderSignedIn(
    <>
      <WorkspaceList mount="sidebar" />
      <View />
    </>,
    { api: {}, lem: { workspace: ws, workspaceSync: sync } },
  );
  return ws;
}

function reading() {
  let status: SyncStatus = 'loading';
  const fns = new Set<() => void>();
  const sync = {
    get status() {
      return status;
    },
    refused: false,
    over: false,
    tryAgain: vi.fn(),
    subscribe: (fn: () => void) => {
      fns.add(fn);
      return () => fns.delete(fn);
    },
  } as unknown as SyncHandle;
  const become = (s: SyncStatus) =>
    act(() => {
      status = s;
      for (const fn of fns) fn();
    });
  return { sync, become };
}

const view = () => within(screen.getByRole('region', { name: 'Workspace' }));
const make = () => view().queryByRole('button', { name: 'New workspace' });
const count = (ws: Workspaces) => ws.toLayout().workspaces.length;
const closeFromMenu = (label: string) => {
  fireEvent.click(screen.getByRole('button', { name: /^Workspace menu:/ }));
  fireEvent.click(screen.getByRole('menuitem', { name: label }));
};

beforeEach(() => history.replaceState(null, '', '/workspaces'));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('no workspaces', () => {
  it('one button makes the first, with its empty pane; that pane closed, there are none again', () => {
    const ws = setup(NONE);
    expect(view().getAllByRole('button')).toEqual([make()]);
    fireEvent.click(make() as HTMLElement);
    expect(count(ws)).toBe(1);
    expect(view().getByTestId('empty-pane')).toBeTruthy();
    expect(make()).toBeNull();
    fireEvent.click(view().getByRole('button', { name: 'Close pane' }));
    expect(count(ws)).toBe(0);
    expect(make()).toBeTruthy();
  });

  it('the last workspace closes from its menu as any other: asked first when it has panes', () => {
    const ws = setup(layoutOf(row(L(1), L(2))));
    closeFromMenu('Close workspace…');
    const asks = within(screen.getByTestId('close-workspace'));
    expect(asks.getByText(/^Its 2 panes close\./)).toBeTruthy();
    expect(count(ws)).toBe(1);
    fireEvent.click(asks.getByRole('button', { name: 'Close workspace' }));
    expect(count(ws)).toBe(0);
    expect(make()).toBeTruthy();
  });

  it('one that holds only its empty pane closes at once', () => {
    const ws = setup(layoutOf(L(null)));
    closeFromMenu('Close workspace');
    expect(count(ws)).toBe(0);
  });

  it('is not said before a read succeeded: Loading once it is late, Try again once it failed', () => {
    vi.useFakeTimers();
    const { sync, become } = reading();
    const ws = setup(NONE, sync);
    const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
    wait(FIRST_READ_MS - 1);
    expect(screen.queryByTestId('no-workspaces')).toBeNull();
    wait(1);
    expect(view().getByText('Loading…')).toBeTruthy();
    expect(make()).toBeNull();
    become('unsaved');
    expect(view().queryByText('Loading…')).toBeNull();
    expect(view().getByText('Failed to load.')).toBeTruthy();
    expect(view().queryByText('No workspaces')).toBeNull();
    expect(view().queryByText('Not saved')).toBeNull();
    expect(make()).toBeNull();
    fireEvent.click(view().getByRole('button', { name: 'Try again' }));
    expect(sync.tryAgain).toHaveBeenCalledOnce();
    become('loading');
    expect(view().getByText('Loading…')).toBeTruthy();
    act(() => ws.adoptLayout(NONE));
    become('saved');
    expect(view().getByText('No workspaces')).toBeTruthy();
    expect(make()).toBeTruthy();
  });

  it('a retry after a quick failure says Loading at once', () => {
    vi.useFakeTimers();
    const { sync, become } = reading();
    setup(NONE, sync);
    become('unsaved');
    act(() => void vi.advanceTimersByTime(0));
    become('loading');
    expect(view().getByText('Loading…')).toBeTruthy();
  });

  it('a workspace made here while the read fails is not saved, and that is said', () => {
    const { sync, become } = reading();
    const ws = setup(NONE, sync);
    become('unsaved');
    act(() => void ws.newWorkspace());
    expect(view().getByText('Not saved')).toBeTruthy();
    expect(view().queryByText('Failed to load.')).toBeNull();
  });
});
