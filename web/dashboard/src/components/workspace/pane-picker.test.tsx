// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceView } from '@/components/WorkspaceView';
import type { DashboardConfig } from '@/lib/config';
import { Workspaces } from '@/runtime/workspace';
import { list, renderSignedIn } from '@/test-utils';
import { ALPHA, BUILD, CFG, SHELL, WEB, el, fake, open } from '@/test-workspace';

vi.mock('@/runtime/connection', async () => {
  const { FakeConn } = await import('@/test-fake-conn');
  return { ResourceConnection: FakeConn, RESTARTED_TEXT: 'This pane stopped and was restarted' };
});
vi.mock('@lem/runtime/lem-label.js', () => ({
  resourceOrigin: async () => 'https://rexample.u.lem.test',
  originCore: async () => 'example',
}));

/** shell and build side by side in "one"; "two" is shown, with its empty pane. */
async function setup() {
  const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1');
  renderSignedIn(<WorkspaceView visible />, {
    api: {
      machines: async () => ({ machines: [ALPHA] }),
      resources: async (id: string) => list(id, [SHELL, BUILD, WEB]),
    },
    lem: { workspace: ws },
  });
  const shell = await open(ws, SHELL);
  act(() => void ws.splitPane(shell.id, 'right'));
  const build = await open(ws, BUILD);
  const one = ws.currentWorkspace;
  act(() => void ws.renameWorkspace(one, 'one'));
  act(() => void ws.newWorkspace());
  const two = ws.currentWorkspace;
  act(() => void ws.renameWorkspace(two, 'two'));
  await screen.findByRole('button', { name: /^shell/ });
  return { ws, shell, build, one, two };
}

const rows = () =>
  within(screen.getByRole('list', { name: 'Terminals and apps' }))
    .getAllByRole('listitem')
    .map((li) => li.textContent);
const row = (name: RegExp) => screen.getByRole('button', { name });
const homes = (ws: Workspaces, id: string) => ws.toLayout().panes.find((p) => p.id === id)?.homes;
const now = (ws: Workspaces, id: string) => ws.snapshot.tabs.find((t) => t.id === id);

beforeEach(() => {
  localStorage.clear();
  history.replaceState(null, '', '/workspace');
});
afterEach(cleanup);

describe('the list in an empty pane', () => {
  it('leaves out what has a pane here, live or away, and says so when nothing is left', async () => {
    const { ws, one } = await setup();
    expect(rows()).toEqual(['shellalpha', 'buildalpha', 'webalpha', 'New terminal']);
    fireEvent.click(row(/^shell/));
    act(() => void ws.splitPane(ws.snapshot.tiles?.selected ?? '', 'right'));
    expect(rows()).toEqual(['buildalpha', 'webalpha', 'New terminal']);
    fireEvent.click(row(/^build/));
    await open(ws, WEB);
    act(() => void ws.movePane(ws.snapshot.tiles?.selected ?? '', { workspace: one }));
    act(() => void ws.switchTo(one));
    act(() => void ws.splitPane(ws.snapshot.tiles?.selected ?? '', 'right'));
    expect(rows()).toEqual(['Nothing else to open.', 'New terminal']);
  });

  it('a press on the row brings the pane here, with the frame and connection it had', async () => {
    const { ws, shell, one, two } = await setup();
    const frame = el(shell);
    fireEvent.click(row(/^shell/));
    expect(ws.currentWorkspace).toBe(two);
    expect(homes(ws, shell.id)).toEqual([two, one]);
    expect(el(now(ws, shell.id) ?? shell)).toBe(frame);
    expect(fake(shell).close).not.toHaveBeenCalled();
    expect(ws.snapshot.tabs).toHaveLength(2);
  });

  it('a press on its icon goes to where it is, and changes no layout', async () => {
    const { ws, shell, one } = await setup();
    const before = ws.toLayout();
    fireEvent.click(
      within(row(/^shell/).closest('li') as HTMLElement).getByRole('button', { name: 'Go to one' }),
    );
    expect(ws.currentWorkspace).toBe(one);
    expect(ws.snapshot.tiles?.selected).toBe(shell.id);
    expect(ws.toLayout()).toBe(before);
  });
});

it('an app open twice elsewhere: the icon and the row are about the same pane', async () => {
  const { ws } = await setup();
  const first = await open(ws, WEB);
  act(() => void ws.renameWorkspace(ws.currentWorkspace, 'first'));
  await act(async () => void (await ws.beside(first.id, ALPHA.machine_id, ALPHA.alias, WEB)));
  const second = ws.snapshot.tabs.find((t) => t.ref.id === WEB.ref.id && t.id !== first.id);
  if (second === undefined) throw new Error('not open twice');
  act(() => void ws.movePane(second.id, { newWorkspace: true }));
  act(() => void ws.renameWorkspace(ws.currentWorkspace, 'second'));
  act(() => void ws.newWorkspace());
  const li = row(/^web/).closest('li') as HTMLElement;
  expect(within(li).getByRole('button', { name: /^Go to/ }).title).toBe('Go to first');
  fireEvent.click(row(/^web/));
  expect(homes(ws, first.id)?.[0]).toBe(ws.currentWorkspace);
  expect(homes(ws, second.id)).toBeUndefined();
});

describe('the pane where it is away', () => {
  it('says "another workspace" where that one has no name: its label is its first pane’s, this one', async () => {
    const { ws, shell, one, two } = await setup();
    fireEvent.click(row(/^shell/));
    act(() => void ws.renameWorkspace(two, ''));
    act(() => void ws.switchTo(one));
    const card = screen.getByTestId('pane-elsewhere');
    expect(card.textContent).toBe('In another workspaceUse here');
    fireEvent.click(within(card).getByRole('button', { name: 'Go to another workspace' }));
    expect(ws.currentWorkspace).toBe(two);
    expect(ws.snapshot.tiles?.selected).toBe(shell.id);
  });

  it('says where it is, goes there by the name, and is no pane on screen', async () => {
    const { ws, shell, build, one, two } = await setup();
    fireEvent.click(row(/^shell/));
    act(() => void ws.switchTo(one));
    const card = screen.getByTestId('pane-elsewhere');
    expect(card.textContent).toBe('In twoUse here');
    expect(ws.shownPanes()).toEqual([build.id]);
    expect(screen.queryByRole('button', { name: 'Connection: shell' })).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: 'Go to two' }));
    expect(ws.currentWorkspace).toBe(two);
    expect(ws.snapshot.tiles?.selected).toBe(shell.id);
  });

  it('Use here makes it live here and the other away', async () => {
    const { ws, shell, one, two } = await setup();
    fireEvent.click(row(/^shell/));
    act(() => void ws.switchTo(one));
    fireEvent.click(within(screen.getByTestId('pane-elsewhere')).getByRole('button', { name: 'Use here' }));
    expect(homes(ws, shell.id)).toEqual([one, two]);
    expect(screen.queryByTestId('pane-elsewhere')).toBeNull();
    act(() => void ws.switchTo(two));
    expect(screen.getByTestId('pane-elsewhere').textContent).toBe('In oneUse here');
  });

  it('is live once the live pane is closed, and nothing stopped', async () => {
    const { ws, shell, one, two } = await setup();
    fireEvent.click(row(/^shell/));
    act(() => void ws.splitPane(shell.id, 'right'));
    act(() => void ws.closeLeaf(shell.id));
    expect(ws.currentWorkspace).toBe(two);
    expect(fake(shell).close).not.toHaveBeenCalled();
    act(() => void ws.switchTo(one));
    expect(screen.queryByTestId('pane-elsewhere')).toBeNull();
    expect(ws.shownPanes()).toContain(shell.id);
  });

  it('opened by name, goes to where it is live', async () => {
    const { ws, shell, one, two } = await setup();
    fireEvent.click(row(/^shell/));
    act(() => void ws.switchTo(one));
    await open(ws, SHELL);
    expect(ws.currentWorkspace).toBe(two);
    expect(homes(ws, shell.id)).toEqual([two, one]);
  });

  it('live in a tab of its own, says so only where it is live', async () => {
    const { ws, shell, one, two } = await setup();
    fireEvent.click(row(/^shell/));
    act(() => ws.elsewhere(shell.id));
    expect(screen.getByTestId('pane-elsewhere').textContent).toBe('In its own tabUse here');
    act(() => void ws.switchTo(one));
    expect(screen.getByTestId('pane-elsewhere').textContent).toBe('In twoUse here');
    act(() => void ws.switchTo(two));
    fireEvent.click(within(screen.getByTestId('pane-elsewhere')).getByRole('button', { name: 'Use here' }));
    expect(now(ws, shell.id)?.elsewhere).toBeUndefined();
  });

  it('taken by another browser while in full screen, full screen ends', async () => {
    const { ws, shell, one, two } = await setup();
    act(() => void ws.switchTo(one));
    const before = ws.toLayout();
    act(() => ws.maximize(shell.id));
    act(() =>
      ws.adoptLayout({
        workspaces: before.workspaces.map((w) =>
          w.id === two ? { ...w, root: { kind: 'leaf', weight: 10000, pane: shell.id } } : w,
        ),
        panes: before.panes.map((p) => (p.id === shell.id ? { ...p, homes: [two, one] } : p)),
      }),
    );
    expect(ws.snapshot.full).toBeNull();
    expect(screen.getByTestId('pane-elsewhere').textContent).toBe('In twoUse here');
  });
});
