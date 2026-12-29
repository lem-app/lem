// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShareItem } from '@/api/types';
import { WorkspaceView } from '@/components/WorkspaceView';
import type { DashboardConfig } from '@/lib/config';
import { Workspaces } from '@/runtime/workspace';
import { list, renderSignedIn } from '@/test-utils';
import { L, apane, app, machine, pid, row, shareId, wid } from '@/test-layout';
import { ALPHA, CFG, SHELL, classes, fake, open } from '@/test-workspace';
import { made } from '@/test-fake-conn';

vi.mock('@/runtime/connection', async () => ({
  ResourceConnection: (await import('@/test-fake-conn')).FakeConn,
  RESTARTED_TEXT: 'This pane stopped and was restarted',
}));
vi.mock('@lem/runtime/lem-label.js', () => ({
  resourceOrigin: async () => 'https://rexample.u.lem.test',
  originCore: async () => 'example',
}));

function setup(afterCrash = false) {
  const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', undefined, {
    panes: true,
    afterCrash,
  });
  renderSignedIn(<WorkspaceView visible />, {
    api: {
      machines: async () => ({ machines: [ALPHA] }),
      resources: async (id: string) => list(id, [SHELL]),
    },
    lem: { workspace: ws },
  });
  return ws;
}

const chip = () => screen.getByRole('button', { name: 'Connection: shell' });
const words = () => {
  const span = chip().querySelector('span.truncate');
  if (span === null) throw new Error('the chip has no words');
  return span;
};

beforeEach(() => {
  localStorage.clear();
  made.length = 0;
  history.replaceState(null, '', '/workspace');
});
afterEach(cleanup);

describe('A pane whose frame is silent', () => {
  it('one ping unanswered: the header says Not responding in words, and nothing of a connection that is well', async () => {
    const ws = setup();
    const t = await open(ws, SHELL);
    const gone = () => screen.queryByRole('button', { name: 'Connection: shell' });
    expect(gone()).toBeNull();
    act(() => fake(t).set({ unresponsive: true }));
    expect(words().textContent).toBe('Not responding');
    expect(classes(words())).not.toContain('sr-only');
    // A status: the pane itself gets no card and no button for it.
    expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    act(() => fake(t).set({ unresponsive: undefined }));
    expect(gone()).toBeNull();
  });

  it('loaded again by the dashboard: it says Connecting until it is live, whatever screen is up, and then that it was restarted', async () => {
    const ws = setup();
    const t = await open(ws, SHELL);
    act(() => fake(t).set({ status: 'connecting', path: null, restarted: true }));
    const connecting = () => {
      expect(screen.getByText(/^Connecting to/).getAttribute('role')).toBe('status');
      expect(screen.queryByText('This pane stopped and was restarted')).toBeNull();
    };
    connecting();
    act(() => fake(t).set({ kept: true }));
    connecting();
    act(() => fake(t).set({ status: 'open', path: 'direct' }));
    connecting();
    act(() => fake(t).set({ kept: undefined }));
    expect(screen.queryByText(/^Connecting to/)).toBeNull();
    const said = screen.getByText('This pane stopped and was restarted');
    expect(said.getAttribute('role')).toBe('status');
    expect(said.closest('button')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
    act(() => fake(t).set({ restarted: undefined }));
    expect(screen.queryByText('This pane stopped and was restarted')).toBeNull();
  });

  it('past the reload limit: Stopped, why, and Reload, which waits for the limit and then loads the frame again', async () => {
    const ws = setup();
    const t = await open(ws, SHELL);
    act(() =>
      fake(t).set({
        status: 'stopped',
        path: null,
        detail: 'This pane stopped responding',
        reconnectsLeft: 0,
      }),
    );
    // In the header and on the card.
    expect(screen.getAllByText('Stopped').length).toBeGreaterThan(0);
    expect(screen.getByText('This pane stopped responding')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    const reload = screen.getByRole('button', { name: 'Reload' });
    expect(reload.hasAttribute('disabled')).toBe(true);
    fireEvent.click(reload);
    expect(fake(t).reloadFrame).not.toHaveBeenCalled();
    act(() => fake(t).set({ reconnectsLeft: 1 }));
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(fake(t).reloadFrame).toHaveBeenCalledTimes(1);
    expect(fake(t).reconnect).not.toHaveBeenCalled();
  });
});

describe('After the dashboard stopped unexpectedly', () => {
  const SHARE: ShareItem = {
    id: shareId(1),
    machine_id: machine(1),
    machine_alias: 'nas',
    resource: app(1),
    resource_label: 'grafana',
    upstream: { port: 3000, family: 'v4' },
    role: 'app.user',
    state: 'active',
    lifetime: 3600,
    created_at: 0,
    invite_expires_at: 0,
    owner_id: 'u_2',
    owner_name: 'Owner',
    owner_provider: 'github',
  };

  it('a shared app says why it was not started, and starts on Resume', async () => {
    const ws = setup(true);
    act(() => {
      ws.adoptLayout({
        workspaces: [{ id: wid(0), root: row(L(1)) }],
        panes: [apane(1, 1, 1, { share_id: shareId(1) })],
      });
      ws.reconcileShares({ state: 'ok', value: [SHARE] });
    });
    const held = await screen.findByTestId('pane-held');
    expect(
      within(held).getByText('The dashboard stopped unexpectedly; shared apps were not restarted'),
    ).toBeTruthy();
    expect(
      within(held)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Resume']);
    expect(made).toEqual([]);
    expect(ws.snapshot.tabs.find((x) => x.id === pid(1))?.idle).toBe('ready');
    fireEvent.click(within(held).getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(made).toEqual([app(1)]));
    await waitFor(() => expect(screen.queryByTestId('pane-held')).toBeNull());
  });
});
