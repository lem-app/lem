// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '@/api/client';
import type { MachineSummary } from '@/api/types';
import { useLem, type Lem } from '@/app-context';
import type { DashboardConfig } from '@/lib/config';
import { NoticesStore } from '@/lib/notices';
import { START_MS } from '@/runtime/machine-channel';
import { aMachine, aTerminal } from '@/runtime/test-sessions';
import { Workspaces } from '@/runtime/workspace';
import { setVisible } from '@/test-channel';
import { fakeLock } from '@/test-lock';
import { list, machine, renderSignedIn } from '@/test-utils';
import { CFG } from '@/test-workspace';
import { AppShell } from './AppShell';

afterEach(cleanup);

// Without it a removed passkey keeps opening a machine that was away when it was removed.
it('tells the lock which machines are there, on whatever page the person is', async () => {
  history.replaceState(null, '', '/machines');
  const lock = fakeLock();
  const told: (readonly MachineSummary[])[] = [];
  lock.answer('online', (l) => void told.push(l));
  const machines = [machine('m_1', 'alpha')];
  const workspace = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1');
  // What else the page asks for never comes.
  const api = new Proxy({} as Partial<Api>, {
    get: (_, what) =>
      what === 'machines'
        ? async () => ({ machines })
        : what === 'resources'
          ? async (id: string) => list(id, [])
          : () => new Promise(() => {}),
  });
  const Shell = () => <AppShell lem={useLem()} />;
  renderSignedIn(<Shell />, {
    api,
    lem: { lock, workspace },
  });
  await waitFor(() => expect(told[0]).toEqual(machines));
});

it('warns of a pass about to end once on every page, a workspace included', async () => {
  const lock = fakeLock({ state: 'open', checked: true, until: Math.floor(Date.now() / 1000) + 3600 });
  const workspace = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1');
  const api = new Proxy({} as Partial<Api>, {
    get: (_, what) => (what === 'machines' ? async () => ({ machines: [] }) : () => new Promise(() => {})),
  });
  const Shell = () => <AppShell lem={useLem()} />;
  for (const page of ['/', '/apps', '/terminals', '/machines', '/settings', '/workspace']) {
    history.replaceState(null, '', page);
    const { unmount } = renderSignedIn(<Shell />, { api, lem: { lock, workspace } });
    const rows = await screen.findAllByTestId('pass-ending');
    expect(rows, page).toHaveLength(1);
    expect(rows[0]?.closest('.hidden'), page).toBeNull();
    expect(rows[0]?.textContent, page).toMatch(/^Passkey due by .*Use passkey/);
    unmount();
  }
});

const A = aMachine('a');

async function shell(agentView: boolean | undefined) {
  const answers: Record<string, () => Promise<unknown>> = {
    machines: async () => ({ machines: [A] }),
    resources: async () => ({
      machine_id: A.machine_id,
      state_id: 's',
      seq: 1,
      resources: [aTerminal('1')],
      unknown: [],
    }),
  };
  const api = new Proxy({} as Api, {
    // What is not answered here is on its way for ever.
    get: (_, name) => answers[String(name)] ?? (() => new Promise(() => {})),
  });
  const workspace = new Workspaces(CFG as unknown as DashboardConfig, api, {} as never, 'u_1', localStorage);
  const machineConnection = vi.spyOn(workspace, 'machineConnection').mockResolvedValue(null);
  const lem = {
    cfg: { installCommand: null, cpOrigin: 'https://app.lem.test' },
    api,
    signaling: { onOperation: () => () => {}, onOpen: () => () => {}, onClose: () => () => {} },
    workspace,
    session: {
      user: { id: 'u_1', issuer: 'https://id.example', name: 'Ada' },
      notices: [],
      ...(agentView === undefined ? {} : { agent_view: agentView }),
    },
    lock: fakeLock(),
    signOut: () => {},
    signOutTo: () => {},
    machineNotices: new NoticesStore(api, { notices: [], more: false }),
  } as unknown as Lem;
  render(<AppShell lem={lem} />);
  await act(async () => vi.advanceTimersByTimeAsync(START_MS * 2));
  return machineConnection;
}

describe('the Agent view', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setVisible(true);
    history.replaceState(null, '', '/');
  });
  afterEach(() => vi.useRealTimers());

  it('asks no machine for anything unless the Agent view is on', async () => {
    expect(await shell(true)).toHaveBeenCalledTimes(1);
    cleanup();
    expect(await shell(false)).not.toHaveBeenCalled();
    cleanup();
    expect(await shell(undefined)).not.toHaveBeenCalled();
  });
});
