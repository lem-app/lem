// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '@/api/client';
import { awaitInventory, runOperation } from '@/api/operations';
import { Device } from '@/device/device';
import { MemoryDeviceStore } from '@/device/store';
import { app, fakeWorkspace, list, machine, renderSignedIn, terminal } from '@/test-utils';
import { MachineView } from './MachineView';

// Only the round trip to the machine is replaced; the documents are real.
vi.mock('@/api/operations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/operations')>()),
  runOperation: vi.fn(async () => ({ ok: true })),
  awaitInventory: vi.fn(async () => true),
}));
const ran = vi.mocked(runOperation);
const awaited = vi.mocked(awaitInventory);

const TERMINAL = terminal('t_1', 'shell');
const APP = app('a_1', 'ollama', 11434);

function renderView(api: Partial<Api> = {}) {
  return renderSignedIn(<MachineView machineId="m_1" />, {
    api: {
      machines: async () => ({ machines: [machine('m_1', 'alpha')] }),
      resources: async (id: string) => list(id, [TERMINAL, APP]),
      ...api,
    },
  });
}

beforeEach(() => {
  ran.mockClear();
  awaited.mockClear();
  history.replaceState(null, '', '/machines/m_1');
});
afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('the machine page', () => {
  it("headed by the name the machine gave in its own terminal once linked, not the account's alias", async () => {
    const store = new MemoryDeviceStore();
    store.pinned.set(
      'u_1',
      new Map([['m_1', { pub: 'A'.repeat(43), key_version: 1, hostname: 'build-box' }]]),
    );
    const device = new Device('u_1', store, { suffix: 'u.lem.test', locks: null });
    renderSignedIn(<MachineView machineId="m_1" />, {
      api: {
        machines: async () => ({ machines: [machine('m_1', 'prod-db')] }),
        resources: async (id: string) => list(id, []),
      },
      lem: { workspace: { ...fakeWorkspace(), device } } as never,
    });
    expect(await screen.findByRole('heading', { level: 1, name: 'build-box' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'prod-db' })).toBeNull();
  });

  it('not linked: headed by the alias, with Link this machine and Use another browser', async () => {
    const device = new Device('u_1', new MemoryDeviceStore(), { suffix: 'u.lem.test', locks: null });
    renderSignedIn(<MachineView machineId="m_1" />, {
      api: {
        machines: async () => ({ machines: [machine('m_1', 'prod-db')] }),
        resources: async (id: string) => list(id, []),
      },
      lem: { workspace: { ...fakeWorkspace(), device } } as never,
    });
    expect(await screen.findByRole('heading', { level: 1, name: 'prod-db' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Link this machine' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Use another browser' })).toBeTruthy();
  });

  it('offline: its last reported cards say "machine offline" and cannot be opened', async () => {
    const { workspace } = renderView({
      machines: async () => ({ machines: [machine('m_1', 'alpha', { online: false })] }),
    });
    const apps = within(await screen.findByRole('list', { name: 'Apps' })).getAllByRole('listitem');
    expect(apps[0]?.textContent).toContain('machine offline');
    expect(apps[0]?.textContent).toContain('was reachable');
    const terminals = within(screen.getByRole('list', { name: 'Terminals' })).getAllByRole('listitem');
    expect(terminals[0]?.textContent).toContain('machine offline');
    // Never seen: no "last seen".
    expect(terminals[0]?.textContent).toContain('was running');
    expect(terminals[0]?.textContent).not.toContain('last seen');
    const resume = screen.getByRole('button', { name: 'Resume shell' }) as HTMLButtonElement;
    const open = screen.getByRole('button', { name: 'Open ollama' }) as HTMLButtonElement;
    expect([resume.disabled, open.disabled]).toEqual([true, true]);
    fireEvent.click(resume);
    expect(workspace.open).not.toHaveBeenCalled();
  });

  it('the stale notice goes once the list shows the change', async () => {
    awaited.mockResolvedValueOnce(false);
    let items = [TERMINAL, APP];
    const { store } = renderView({ resources: async (id: string) => list(id, items) });
    fireEvent.click(await screen.findByRole('button', { name: 'More: ollama' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete app' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete ollama' }));
    expect(await screen.findByText(/The machine has not reported this change yet/)).toBeTruthy();
    items = [TERMINAL];
    await store.reloadMachine('m_1');
    await waitFor(() =>
      expect(screen.queryByText(/The machine has not reported this change yet/)).toBeNull(),
    );
  });
});

describe('removing the machine', () => {
  it('a failure shows in the dialog, which stays', async () => {
    const revokeMachine = vi.fn(async () => {
      throw new Error('Sign in again to do that.');
    });
    renderView({ revokeMachine });
    fireEvent.click(await screen.findByRole('button', { name: 'Remove machine' }));
    const ask = screen.getByRole('alertdialog', { name: 'Remove alpha' });
    fireEvent.click(within(ask).getByRole('button', { name: 'Remove alpha' }));
    expect(await within(ask).findByText('Sign in again to do that.')).toBeTruthy();
    expect(location.pathname).toBe('/machines/m_1');
  });
});

describe('a machine not in the list', () => {
  it('is looked up once more (just enrolled) before the page says there is none', async () => {
    let machines = [machine('m_1', 'alpha')];
    const { store } = renderSignedIn(<MachineView machineId="m_2" />, {
      api: {
        machines: async () => {
          const out = { machines };
          machines = [machine('m_1', 'alpha'), machine('m_2', 'fresh')];
          return out;
        },
        resources: async (id: string) => list(id, [TERMINAL]),
      },
    });
    expect(await screen.findByRole('heading', { name: 'fresh' })).toBeTruthy();
    expect(await screen.findByRole('list', { name: 'Terminals' })).toBeTruthy();
    expect(screen.queryByText('There is no such machine in your account.')).toBeNull();
    expect(store.getSnapshot().active).toHaveLength(2);
  });
});
