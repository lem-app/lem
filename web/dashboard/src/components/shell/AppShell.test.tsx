// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Api } from '@/api/client';
import type { Lem } from '@/app-context';
import type { DashboardConfig } from '@/lib/config';
import { NoticesStore } from '@/lib/notices';
import { START_MS } from '@/runtime/machine-channel';
import { aMachine, aTerminal } from '@/runtime/test-sessions';
import { Workspaces } from '@/runtime/workspace';
import { setVisible } from '@/test-channel';
import { CFG } from '@/test-workspace';
import { AppShell } from './AppShell';

beforeEach(() => {
  vi.useFakeTimers();
  setVisible(true);
  history.replaceState(null, '', '/');
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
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
    signOut: () => {},
    signOutTo: () => {},
    machineNotices: new NoticesStore(api, { notices: [], more: false }),
  } as unknown as Lem;
  render(<AppShell lem={lem} />);
  await act(async () => vi.advanceTimersByTimeAsync(START_MS * 2));
  return machineConnection;
}

it('asks no machine for anything unless the Agent view is on', async () => {
  expect(await shell(true)).toHaveBeenCalledTimes(1);
  cleanup();
  expect(await shell(false)).not.toHaveBeenCalled();
  cleanup();
  expect(await shell(undefined)).not.toHaveBeenCalled();
});
