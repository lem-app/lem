// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '@/api/client';
import type { ShareItem } from '@/api/types';
import { SharingStore } from '@/lib/share-store';
import { fakeWorkspace, list, machine, renderSignedIn, terminal } from '@/test-utils';
import { share, shareN } from '@/test-sharing';
import { FakeSessions } from '@/runtime/test-sessions';
import { EmptyPane } from './PaneHeader';

const LAPTOP = machine('m_own', 'desk');

async function renderPane(mine: ShareItem[], sessions?: FakeSessions) {
  const api = {
    machines: async () => ({ machines: [LAPTOP] }),
    resources: async (id: string) => list(id, [terminal('trm_01JDX5Q0Z8K3M4N5P6R7S8T9OW', 'own shell')]),
    shared: vi.fn(async () => ({ shares: mine, invitations_total: 0 })),
    shares: vi.fn(async () => ({ shares: [] })),
  };
  const sharing = new SharingStore(api as unknown as Api, { on: true, apps: true });
  await sharing.refresh('shared');
  const workspace = { ...fakeWorkspace(), openShared: vi.fn(async () => 'tab-2') };
  const r = renderSignedIn(<EmptyPane style={{}} compact={false} onDrag={() => {}} />, {
    api: api as unknown as Partial<Api>,
    sharing,
    lem: { workspace } as never,
    ...(sessions === undefined ? {} : { sessions }),
  });
  await act(async () => {
    await new Promise((res) => setTimeout(res, 0));
  });
  return { ...r, workspace };
}

afterEach(cleanup);

describe('a blank pane', () => {
  it('offers what is shared with the user, and only shares in force', async () => {
    const active = shareN(1, { state: 'active', resource_label: 'build', owner_name: 'Ada' });
    const ended = shareN(2, { state: 'revoked', resource_label: 'old logs', ended_at: 1 });
    const invited = shareN(3, { state: 'invited', resource_label: 'not yet' });
    const away = shareN(4, {
      state: 'active',
      role: 'app.user',
      resource: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9VX',
      resource_label: 'grafana',
    });
    const { workspace } = await renderPane([active, ended, invited, away]);

    const section = screen.getByRole('list', { name: 'Shared with me' });
    expect(within(section).queryByText('old logs')).toBeNull();
    expect(within(section).queryByText('not yet')).toBeNull();
    // An app not on its machine is a status, not a button.
    expect(within(section).getByText('grafana').closest('button')).toBeNull();
    expect(within(section).getByText('Offline')).toBeTruthy();

    const open = within(section).getByRole('button', { name: /build/ });
    expect(open.textContent).toContain("Ada's laptop");
    fireEvent.click(open);
    expect(workspace.openShared).toHaveBeenCalledWith(
      active,
      expect.objectContaining({ label: 'build' }),
      true,
    );
  });

  it("without the machine's name, says whose it is, and the pane takes that", async () => {
    const s = shareN(1, {
      state: 'active',
      resource_label: 'build',
      owner_name: 'James',
      machine_alias: undefined,
    });
    const { workspace } = await renderPane([s]);
    const open = screen.getByRole('button', { name: /build/ });
    expect(open.textContent).toContain("James's machine");
    fireEvent.click(open);
    expect(workspace.openShared).toHaveBeenCalledWith(
      s,
      expect.objectContaining({ machine: "James's machine" }),
      true,
    );
  });

  it('looks as before when nothing is shared, or only ended shares', async () => {
    await renderPane([share({ state: 'ended', ended_at: 1 })]);
    expect(await screen.findByText('own shell')).toBeTruthy();
    expect(screen.queryByText('Shared with me')).toBeNull();
    expect(screen.queryByRole('list', { name: 'Shared with me' })).toBeNull();
  });
});

describe('New session in a blank pane', () => {
  const entries = () =>
    within(screen.getByRole('list', { name: 'Terminals and apps' }))
      .getAllByRole('button')
      .map((b) => b.textContent);

  it('is the first entry, and opens its dialog', async () => {
    await renderPane([], new FakeSessions());
    expect(entries()[0]).toBe('New session');
    fireEvent.click(screen.getByRole('button', { name: 'New session' }));
    expect(await screen.findByRole('dialog', { name: 'New session' })).toBeTruthy();
  });

  it('is not there with the Agent view off', async () => {
    await renderPane([]);
    expect(entries()).not.toContain('New session');
  });
});
