// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '@/api/client';
import type { MachineSummary } from '@/api/types';
import { useLem, type Lem } from '@/app-context';
import type { DashboardConfig } from '@/lib/config';
import { NoticesStore } from '@/lib/notices';
import { START_MS } from '@/runtime/machine-channel';
import { aMachine, aTerminal } from '@/runtime/test-sessions';
import { Workspaces } from '@/runtime/workspace';
import { FakeLink, setVisible } from '@/test-channel';
import { L, layoutOf } from '@/test-layout';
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

it('a menu opened before the workspaces are read stays open as they come', async () => {
  history.replaceState(null, '', '/settings/security');
  const workspace = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1');
  const api = new Proxy({} as Partial<Api>, {
    get: (_, what) => (what === 'machines' ? async () => ({ machines: [] }) : () => new Promise(() => {})),
  });
  const Shell = () => <AppShell lem={useLem()} />;
  renderSignedIn(<Shell />, { api, lem: { lock: fakeLock(), workspace } });
  fireEvent.click((await screen.findAllByRole('button', { name: /^Account menu/ }))[0] as HTMLElement);
  expect(screen.queryByTestId('panes')).toBeNull();
  act(() => workspace.adoptLayout(layoutOf(L(1))));
  expect(screen.getByTestId('panes')).toBeTruthy();
  expect(screen.queryByRole('menu', { name: 'Account' })).not.toBeNull();
});

it('takes the names a machine sealed off the page when told, and asks nobody', async () => {
  history.replaceState(null, '', '/');
  let hide: (id: string) => void = () => {};
  const names: Lem['names'] = {
    subscribe: () => () => {},
    watchHidden: (fn) => {
      hide = fn;
      return () => {};
    },
    link: async () => null,
  };
  const build = { ...aTerminal('1'), label: 'build', name: 'AAAA' };
  const resources = vi.fn(async () => list('m_1', [build]));
  const api = new Proxy({} as Partial<Api>, {
    get: (_, what) =>
      what === 'machines'
        ? async () => ({ machines: [machine('m_1', 'alpha')] })
        : what === 'resources'
          ? resources
          : () => new Promise(() => {}),
  });
  const workspace = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1');
  const Shell = () => <AppShell lem={useLem()} />;
  renderSignedIn(<Shell />, { api, lem: { lock: fakeLock(), workspace, names } });
  expect((await screen.findAllByText('build')).length).toBeGreaterThan(0);
  resources.mockClear();
  act(() => hide('m_1'));
  expect(screen.queryByText('build')).toBeNull();
  expect(resources).not.toHaveBeenCalled();
});

const A = aMachine('a');

async function shell(
  agentView: boolean | undefined,
  ms = START_MS * 2,
  made: Awaited<ReturnType<Workspaces['machineConnection']>> = null,
) {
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
  const machineConnection = vi.spyOn(workspace, 'machineConnection').mockResolvedValue(made);
  const lem = {
    takeAddTrip: () => null,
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
  const { rerender } = render(<AppShell lem={lem} />);
  await act(async () => vi.advanceTimersByTimeAsync(ms));
  const turnOff = () =>
    rerender(<AppShell lem={{ ...lem, session: { ...lem.session, agent_view: false } }} />);
  return Object.assign(machineConnection, { workspace, turnOff });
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

  it.each([
    ['the sign-in ends', (s: Awaited<ReturnType<typeof shell>>) => s.workspace.closeAll()],
    ['the Agent view is turned off', (s: Awaited<ReturnType<typeof shell>>) => s.turnOff()],
  ])('takes the sessions off the page as %s', async (_, end) => {
    const link = new FakeLink(A.machine_id, 'trm_1');
    const made = await shell(true, 0, { conn: link, host: link.host } as never);
    const title = 'Fix the login';
    const sessions = [{ terminal: 'trm_1', title, folder: '/w', state: 'idle' as const, since: 1 }];
    act(() => {
      link.set('open');
      link.say({ s: 'list', sessions, more: false });
    });
    expect(screen.getAllByText(title).length).toBeGreaterThan(0);
    act(() => end(made));
    expect(screen.queryByText(title)).toBeNull();
  });

  it('asks as soon as the machines are known', async () => {
    expect(await shell(true, 0)).toHaveBeenCalledTimes(1);
  });

  it.each(['/workspaces', '/tab/abc'])('asks late on %s', async (path) => {
    history.replaceState(null, '', path);
    const asks = await shell(true, START_MS - 1);
    expect(asks).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(asks).toHaveBeenCalledTimes(1);
  });
});
