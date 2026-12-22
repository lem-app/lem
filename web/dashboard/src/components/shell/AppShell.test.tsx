// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import type { Api } from '@/api/client';
import type { MachineSummary } from '@/api/types';
import { useLem } from '@/app-context';
import type { DashboardConfig } from '@/lib/config';
import { Workspaces } from '@/runtime/workspace';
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
