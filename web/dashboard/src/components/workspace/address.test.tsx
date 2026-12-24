// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LemContext, type Lem } from '@/app-context';
import type { DashboardConfig } from '@/lib/config';
import { navigate, useRoute, WORKSPACES_PATH, workspacePath } from '@/lib/router';
import type { Layout } from '@/runtime/layout/model';
import { Workspaces } from '@/runtime/workspace';
import { L, layoutOf, pid, row, wid } from '@/test-layout';
import { CFG } from '@/test-workspace';
import { useWorkspaceAddress } from './address';

// Two workspaces: panes 1 and 2 side by side, and pane 3.
const TWO = layoutOf(row(L(1), L(2)), L(3));

function page(path: string, layout: Layout | null = TWO) {
  history.pushState(null, '', path);
  const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', localStorage);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <LemContext.Provider value={{ workspace: ws } as unknown as Lem}>{children}</LemContext.Provider>
  );
  const { result } = renderHook(() => useWorkspaceAddress(useRoute()), { wrapper });
  const adopt = (l: Layout) => act(() => ws.adoptLayout(l));
  if (layout !== null) adopt(layout);
  const at = () => [ws.currentWorkspace, ws.snapshot.tiles?.selected];
  return { ws, adopt, at, settled: () => result.current };
}
const back = async (to: string) => {
  act(() => history.back());
  await waitFor(() => expect(location.pathname).toBe(to));
};

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  history.replaceState(null, '', '/');
});

describe('the address of the Workspaces view', () => {
  it('opens the workspace and the pane it names, not the one this browser showed last', () => {
    page(workspacePath(wid(0), pid(1)));
    cleanup();
    const p = page(workspacePath(wid(1), pid(3)), null);
    expect(p.settled(), 'before the workspaces are read').toBe(false);
    expect(location.pathname, 'judged unknown before the read').toBe(workspacePath(wid(1), pid(3)));
    p.adopt(TWO);
    expect(p.at()).toEqual([wid(1), pid(3)]);
    expect(p.settled()).toBe(true);
    cleanup();
    expect(page(workspacePath(wid(0), pid(2))).at()).toEqual([wid(0), pid(2)]);
  });

  it('/workspaces becomes the address of the one shown, in place', () => {
    const before = history.length;
    page(WORKSPACES_PATH);
    expect(location.pathname).toBe(workspacePath(wid(0), pid(1)));
    expect(history.length).toBe(before + 1);
  });

  it('another workspace is a new entry, another pane is not, and Back returns', async () => {
    const { ws, at } = page(workspacePath(wid(0), pid(1)));
    const before = history.length;
    act(() => ws.select(pid(2)));
    expect(location.pathname).toBe(workspacePath(wid(0), pid(2)));
    expect(history.length).toBe(before);
    act(() => {
      ws.switchTo(wid(1));
      navigate(WORKSPACES_PATH);
    });
    expect(location.pathname).toBe(workspacePath(wid(1), pid(3)));
    expect(history.length).toBe(before + 1);
    await back(workspacePath(wid(0), pid(2)));
    expect(at()).toEqual([wid(0), pid(2)]);
    act(() => history.forward());
    await waitFor(() => expect(at()).toEqual([wid(1), pid(3)]));
    expect(history.length).toBe(before + 1);
  });

  it('a pane moved to a new workspace is followed there, and Back returns', async () => {
    const { ws, at } = page(workspacePath(wid(0), pid(1)));
    const before = history.length;
    act(() => expect(ws.movePane(pid(2), { newWorkspace: true })).toBeNull());
    const made = ws.currentWorkspace;
    expect(made).not.toBe(wid(0));
    expect(at()).toEqual([made, pid(2)]);
    expect(location.pathname).toBe(workspacePath(made, pid(2)));
    expect(history.length).toBe(before + 1);
    await back(workspacePath(wid(0), pid(1)));
    expect(at()).toEqual([wid(0), pid(1)]);
  });

  it('a pane moved to a workspace that is there is followed there too, and Back returns', async () => {
    const { ws, at } = page(workspacePath(wid(0), pid(1)));
    const before = history.length;
    act(() => expect(ws.movePane(pid(2), { workspace: wid(1) })).toBeNull());
    expect(at()).toEqual([wid(1), pid(2)]);
    expect(location.pathname).toBe(workspacePath(wid(1), pid(2)));
    expect(history.length).toBe(before + 1);
    await back(workspacePath(wid(0), pid(1)));
    expect(at()).toEqual([wid(0), pid(1)]);
  });

  it('the last workspace closed is /workspaces in its place, and the next one made takes it over', () => {
    const { ws, settled } = page(workspacePath(wid(0), pid(1)), layoutOf(L(1)));
    const before = history.length;
    act(() => ws.close(pid(1)));
    expect(location.pathname).toBe(WORKSPACES_PATH);
    expect(settled()).toBe(true);
    act(() => void ws.newWorkspace());
    expect(location.pathname).toBe(workspacePath(ws.currentWorkspace));
    expect(history.length).toBe(before);
  });

  it('from another page, a chosen workspace is one entry', () => {
    const { ws } = page('/apps');
    const before = history.length;
    act(() => {
      ws.switchTo(wid(1));
      navigate(WORKSPACES_PATH);
    });
    expect(location.pathname).toBe(workspacePath(wid(1), pid(3)));
    expect(history.length).toBe(before + 1);
  });

  it.each([workspacePath('work_none'), '/workspaces/no', `/workspaces/${wid(0)}/no.pe`])(
    '%s goes Home, and changes nothing',
    (path) => {
      const { ws, at } = page(path);
      expect(location.pathname).toBe('/');
      expect(ws.workspaceModel).toEqual(TWO);
      expect(at()).toEqual([wid(0), pid(1)]);
    },
  );

  it('a pane that is gone leaves its workspace open', () => {
    const { at } = page(workspacePath(wid(1), pid(9)));
    expect(at()).toEqual([wid(1), pid(3)]);
    expect(location.pathname).toBe(workspacePath(wid(1), pid(3)));
  });

  it('renamed or moved, a workspace keeps its address; closed, its entry is replaced', () => {
    const { ws } = page(workspacePath(wid(1), pid(3)));
    const before = history.length;
    act(() => {
      ws.renameWorkspace(wid(1), 'my project');
      ws.moveWorkspace(wid(1), 0);
    });
    expect(location.pathname).toBe(workspacePath(wid(1), pid(3)));
    act(() => void ws.closeWorkspace(wid(1)));
    expect(location.pathname).toBe(workspacePath(wid(0), pid(1)));
    expect(history.length).toBe(before);
  });

  it('a switch by the address counts as not the person’s: no pane is given the keys', async () => {
    const { ws } = page(workspacePath(wid(0), pid(1)));
    act(() => void ws.switchTo(wid(1)));
    const mark = ws.autoMark;
    await back(workspacePath(wid(0), pid(1)));
    expect(ws.autoMark).toBeGreaterThan(mark);
    expect(ws.wantsKeys()).toBeNull();
  });
});
