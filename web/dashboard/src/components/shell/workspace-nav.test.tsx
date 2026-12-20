// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkspaceList } from '@/components/workspace/WorkspaceList';
import type { DashboardConfig } from '@/lib/config';
import { workspacePath } from '@/lib/router';
import type { Layout } from '@/runtime/layout/model';
import { Workspaces } from '@/runtime/workspace';
import { L, layoutOf, pid, row, wid } from '@/test-layout';
import { renderSignedIn } from '@/test-utils';
import { CFG } from '@/test-workspace';
import { SidebarRail } from './Sidebar';

// Two workspaces: panes 1 and 2 side by side, and pane 3.
const TWO = layoutOf(row(L(1), L(2)), L(3));

function setup(ui: (ws: Workspaces) => ReactNode, layout: Layout = TWO) {
  const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', localStorage);
  act(() => ws.adoptLayout(layout));
  renderSignedIn(ui(ws), { api: {}, lem: { workspace: ws } });
  return ws;
}

beforeEach(() => {
  localStorage.clear();
  history.replaceState(null, '', '/');
});
afterEach(cleanup);

describe('the collapsed sidebar’s Workspaces', () => {
  it('with more than one workspace, asks which and goes there; with one, goes at once', () => {
    const rail = (ws: Workspaces) => (
      <SidebarRail route={{ name: 'home' }} workspaces={ws.snapshot.tiles?.workspaces.length ?? 0} />
    );
    const ws = setup(rail);
    const trigger = screen.getByRole('button', { name: /^Workspaces/ });
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    fireEvent.click(trigger);
    const menu = screen.getByRole('menu', { name: 'Workspaces' });
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((m) => m.textContent),
    ).toEqual(['Terminal +1', 'Terminal', 'New workspace']);
    fireEvent.click(within(menu).getAllByRole('menuitem')[1] as HTMLElement);
    expect(ws.currentWorkspace).toBe(wid(1));
    expect(location.pathname).toBe('/workspaces');

    cleanup();
    setup(rail, layoutOf(L(1)));
    const link = screen.getByRole('link', { name: /^Workspaces/ });
    expect(link.getAttribute('href')).toBe('/workspaces');
    expect(screen.queryByRole('button', { name: /^Workspaces/ })).toBeNull();
  });
});

describe('a workspace’s name in the sidebar', () => {
  const entry = (i: number) => document.querySelectorAll<HTMLElement>('[data-ws-entry]')[i] as HTMLElement;
  const field = () => screen.getByRole('textbox', { name: 'Workspace name' });
  const names = (ws: Workspaces) => ws.snapshot.tiles?.workspaces.map((w) => w.name);

  it('a double click renames it in place: Enter keeps, Esc and an empty name do not, too long is refused', () => {
    history.replaceState(null, '', workspacePath(wid(0), pid(1)));
    const ws = setup(() => <WorkspaceList mount="sidebar" />);

    fireEvent.doubleClick(within(entry(1)).getByText('Terminal'));
    fireEvent.change(field(), { target: { value: '  build  ' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(names(ws)).toEqual([undefined, 'build']);
    expect(document.activeElement).toBe(within(entry(1)).getAllByRole('button')[0]);

    fireEvent.doubleClick(within(entry(1)).getByText('build'));
    expect((field() as HTMLInputElement).value).toBe('build');
    fireEvent.change(field(), { target: { value: 'tests' } });
    fireEvent.keyDown(field(), { key: 'Escape' });
    expect(names(ws)).toEqual([undefined, 'build']);

    fireEvent.doubleClick(within(entry(1)).getByText('build'));
    fireEvent.change(field(), { target: { value: '   ' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(names(ws)).toEqual([undefined, 'build']);

    fireEvent.doubleClick(within(entry(1)).getByText('build'));
    fireEvent.change(field(), { target: { value: 'x'.repeat(33) } });
    expect(field().getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText('At most 32 bytes.')).toBeTruthy();
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(field()).toBeTruthy();
    expect(names(ws)).toEqual([undefined, 'build']);
  });

  it('a single press switches at once, with no wait for a second', () => {
    history.replaceState(null, '', workspacePath(wid(0), pid(1)));
    const ws = setup(() => <WorkspaceList mount="sidebar" />);
    // jsdom has no PointerEvent.
    const pointer = (target: EventTarget, type: string) =>
      act(() => {
        const e = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
        Object.defineProperty(e, 'pointerId', { value: 1 });
        Object.defineProperty(e, 'isPrimary', { value: true });
        target.dispatchEvent(e);
      });
    pointer(entry(1), 'pointerdown');
    pointer(window, 'pointerup');
    expect(ws.currentWorkspace).toBe(wid(1));
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});
