// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '@/api/client';
import { awaitInventory, runOperation } from '@/api/operations';
import type { OperationDoc } from '@/api/types';
import { app, list, machine, renderSignedIn, terminal } from '@/test-utils';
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

const docs = (): OperationDoc[] => ran.mock.calls.map((c) => c[3]);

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
  it('shows the machine, its apps and terminals as cards', async () => {
    renderView();
    expect(await screen.findByRole('heading', { name: 'alpha', level: 1 })).toBeTruthy();
    const apps = within(await screen.findByRole('list', { name: 'Apps' })).getAllByRole('listitem');
    expect(apps).toHaveLength(1);
    expect(apps[0]?.textContent).toContain('ollama');
    expect(apps[0]?.textContent).toContain('127.0.0.1:11434');
    const terminals = within(screen.getByRole('list', { name: 'Terminals' })).getAllByRole('listitem');
    expect(terminals[0]?.textContent).toContain('shell');
    expect(terminals[0]?.textContent).toContain('running');
    expect(screen.getByRole('link', { name: 'Machines' }).getAttribute('href')).toBe('/machines');
  });

  it('its stopped terminals folded under Stopped, closed until opened', async () => {
    renderView({
      resources: async (id: string) =>
        list(id, [
          TERMINAL,
          terminal('t_2', 'build', { state: 'exited' }),
          terminal('t_3', 'old', { state: 'stopped' }),
          APP,
        ]),
    });
    const terminals = within(await screen.findByRole('list', { name: 'Terminals' })).getAllByRole('listitem');
    expect(terminals.map((li) => li.querySelector('h3')?.textContent)).toEqual(['shell']);
    // The section counts its main list; the fold counts its own.
    expect(screen.getByRole('heading', { name: 'Terminals' }).parentElement?.textContent).toBe('Terminals1');
    expect(screen.getByRole('heading', { name: 'Apps' }).parentElement?.textContent).toBe('Apps1');
    // Apps have none stopped: no fold there.
    const folds = screen.getAllByRole('button', { name: /^Stopped/ });
    expect(folds).toHaveLength(1);
    expect(folds[0]?.textContent).toBe('Stopped2');
    expect(folds[0]?.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(folds[0] as HTMLElement);
    const stopped = within(screen.getByRole('list', { name: 'Stopped terminals' })).getAllByRole('listitem');
    expect(stopped.map((li) => li.querySelector('h3')?.textContent)).toEqual(['build', 'old']);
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

  it('loading, then empty sections say so', async () => {
    renderView({ resources: async (id: string) => list(id, []) });
    expect(screen.getByRole('status', { name: 'Loading apps' })).toBeTruthy();
    expect(await screen.findByText('No apps connected yet.')).toBeTruthy();
    expect(screen.getByText('No terminals yet.')).toBeTruthy();
  });

  it('a list that cannot be read says why, with Try again', async () => {
    renderView({
      resources: async () => {
        throw new Error('The machine is unreachable.');
      },
    });
    expect(await screen.findByText('The machine is unreachable.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Apps' })).toBeNull();
  });

  it('a card opens in the workspace', async () => {
    const { workspace } = renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'Resume shell' }));
    expect(workspace.open).toHaveBeenCalledWith('m_1', 'alpha', TERMINAL);
    await waitFor(() => expect(location.pathname).toBe('/workspace'));
  });

  it("a card's More opens the resource dialog, where the terminal is stopped", async () => {
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'More: shell' }));
    const dialog = screen.getByRole('dialog', { name: 'shell' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop terminal' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop shell' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(docs()).toEqual([
      expect.objectContaining({ kind: 'terminal.stop', target: { kind: 'terminal', id: 't_1' } }),
    ]);
  });

  it('says so when the machine has not reported the change, until Refresh', async () => {
    awaited.mockResolvedValueOnce(false);
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'More: ollama' }));
    const dialog = screen.getByRole('dialog', { name: 'ollama' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete app' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete ollama' }));
    expect(await screen.findByText(/The machine has not reported this change yet/)).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(screen.queryByText(/The machine has not reported this change yet/)).toBeNull();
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
  it('asks in an alertdialog that names it and says it is final; Cancel has the focus', async () => {
    const revokeMachine = vi.fn(async () => {});
    renderView({ revokeMachine });
    fireEvent.click(await screen.findByRole('button', { name: 'Remove machine' }));
    const ask = screen.getByRole('alertdialog', { name: 'Remove alpha' });
    expect(ask.textContent).toContain(
      'this cannot be undone: to use it again it must enroll as a new machine',
    );
    expect(document.activeElement).toBe(within(ask).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(revokeMachine).not.toHaveBeenCalled();
  });

  it('once confirmed, removes it and goes to Machines', async () => {
    const revokeMachine = vi.fn(async () => {});
    renderView({ revokeMachine });
    fireEvent.click(await screen.findByRole('button', { name: 'Remove machine' }));
    const ask = screen.getByRole('alertdialog', { name: 'Remove alpha' });
    fireEvent.click(within(ask).getByRole('button', { name: 'Remove alpha' }));
    await waitFor(() => expect(location.pathname).toBe('/machines'));
    expect(revokeMachine).toHaveBeenCalledWith('m_1');
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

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

  it('a removed machine says so, and cannot be removed again', async () => {
    renderView({ machines: async () => ({ machines: [machine('m_1', 'alpha', { status: 'revoked' })] }) });
    expect(await screen.findByText(/This machine was removed/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Remove machine' })).toBeNull();
    expect(screen.queryByRole('list', { name: 'Apps' })).toBeNull();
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

  it('says so when it is still not there', async () => {
    renderSignedIn(<MachineView machineId="m_9" />, {
      api: {
        machines: async () => ({ machines: [machine('m_1', 'alpha')] }),
        resources: async (id: string) => list(id, []),
      },
    });
    expect(await screen.findByText('There is no such machine in your account.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Remove machine' })).toBeNull();
  });
});

describe('creating from the machine page', () => {
  it('New terminal and Connect app open their dialogs, run on this machine', async () => {
    renderView();
    await screen.findByRole('list', { name: 'Terminals' });
    fireEvent.click(screen.getByRole('button', { name: 'New terminal' }));
    const terminalDialog = screen.getByRole('dialog', { name: 'New terminal' });
    expect((within(terminalDialog).getByLabelText('Run on') as HTMLSelectElement).value).toBe('m_1');
    fireEvent.click(screen.getByRole('button', { name: 'Connect app' }));
    expect(screen.queryByRole('dialog', { name: 'New terminal' })).toBeNull();
    const appDialog = screen.getByRole('dialog', { name: 'Connect an app' });
    expect((within(appDialog).getByLabelText('Run on') as HTMLSelectElement).value).toBe('m_1');
    expect(docs()).toEqual([]);
  });
});
