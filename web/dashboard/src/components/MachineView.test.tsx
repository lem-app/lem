// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError, type Api } from '@/api/client';
import { awaitInventory, OperationUnsettled, runOperation } from '@/api/operations';
import { leavePage } from '@/lib/sharing';
import { app, list, machine, renderSignedIn, terminal } from '@/test-utils';
import { fakeLock } from '@/test-lock';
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
      throw new Error('No answer.');
    });
    renderView({ revokeMachine });
    fireEvent.click(await screen.findByRole('button', { name: 'Remove machine' }));
    const ask = screen.getByRole('alertdialog', { name: 'Remove alpha' });
    fireEvent.click(within(ask).getByRole('button', { name: 'Remove alpha' }));
    expect(await within(ask).findByText('No answer.')).toBeTruthy();
    expect(location.pathname).toBe('/machines/m_1');
  });

  it('without a recent sign-in: straight to the step-up, back to this dialog', async () => {
    const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    const revokeMachine = vi.fn(async () => {
      throw new ProblemError({
        type: 'about:blank',
        title: 'Recent sign-in required',
        status: 401,
        code: 'reauth_required',
      });
    });
    renderView({ revokeMachine });
    fireEvent.click(await screen.findByRole('button', { name: 'Remove machine' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove alpha' }));
    await waitFor(() =>
      expect(to).toHaveBeenCalledWith(
        `/auth/step-up?return_to=${encodeURIComponent('/machines/m_1?remove=machine')}`,
      ),
    );
    expect(screen.queryByRole('alert')).toBeNull();
    to.mockRestore();
  });

  it('back from the step-up: the dialog again, for one more click; nothing removed by itself', async () => {
    history.replaceState(null, '', '/machines/m_1?remove=machine');
    const revokeMachine = vi.fn(async () => {});
    renderView({ revokeMachine });
    const ask = await screen.findByRole('alertdialog', { name: 'Remove alpha' });
    expect(location.search).toBe('');
    expect(revokeMachine).not.toHaveBeenCalled();
    fireEvent.click(within(ask).getByRole('button', { name: 'Remove alpha' }));
    await waitFor(() => expect(revokeMachine).toHaveBeenCalledWith('m_1'));
  });

  it('what this browser knows of it for Lock goes with it, and only once it is removed', async () => {
    const order: string[] = [];
    let fail = true;
    const lock = fakeLock();
    lock.answer('forget', async (id) => void order.push(`forget ${id}`));
    const revokeMachine = async () => {
      if (fail) throw new Error('no');
      order.push('revoked');
    };
    renderSignedIn(<MachineView machineId="m_1" />, {
      api: {
        machines: async () => ({ machines: [machine('m_1', 'alpha')] }),
        resources: async () => list('m_1', []),
        revokeMachine,
      },
      lem: { lock },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Remove machine' }));
    const remove = () => fireEvent.click(screen.getByRole('button', { name: 'Remove alpha' }));
    remove();
    expect(await screen.findByText('no')).toBeTruthy();
    expect(order).toEqual([]);
    fail = false;
    remove();
    await waitFor(() => expect(order).toEqual(['revoked', 'forget m_1']));
  });
});

describe('terminals left running from an older release', () => {
  const old = (lack?: string[]) => ({
    resources: async (id: string) => ({
      ...list(id, [TERMINAL]),
      ...(lack === undefined ? {} : { terminals_lack: lack }),
    }),
  });
  const notice = () => screen.queryByRole('region', { name: 'Terminals restart' });

  it('the owner is told what a restart brings and closes, and restarts only after confirming', async () => {
    let lack: string[] | undefined = ['agents', 'colours', 'a_later_word'];
    ran.mockImplementationOnce(async () => {
      lack = undefined;
      return { ok: true };
    });
    renderSignedIn(<MachineView machineId="m_1" />, {
      api: {
        machines: async () => ({ machines: [machine('m_1', 'alpha')] }),
        resources: (id: string) => old(lack).resources(id),
      },
      lem: {
        session: {
          user: { id: 'u_1', issuer: 'https://id.example', name: 'Ada' },
          tenant: { id: 't_1', name: 'Ada' },
          step_up_fresh: true,
          cp_origin: 'https://app.lem.test',
          agent_view: true,
        },
      },
    });
    const n = await screen.findByRole('region', { name: 'Terminals restart' });
    expect(n.textContent).toContain(
      'Restarting brings the Agent view, and closes the terminals open on alpha.',
    );
    fireEvent.click(within(n).getByRole('button', { name: 'Restart terminals' }));
    const ask = screen.getByRole('alertdialog', { name: 'Restart the terminals on alpha' });
    expect(ask.textContent).toContain(
      'Every terminal open on alpha closes now, and everything started from them stops, even in the background.',
    );
    expect(ran).not.toHaveBeenCalled();
    fireEvent.click(within(ask).getByRole('button', { name: 'Restart terminals' }));
    await waitFor(() => expect(notice()).toBeNull());
    expect(ran.mock.calls[0]?.[4]).toMatchObject({
      kind: 'terminals.restart',
      target: { kind: 'machine', id: 'm_1' },
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('not for a holder that lacks nothing, nor for a guest, whose list has no such machine', async () => {
    renderView(old());
    await screen.findByRole('list', { name: 'Terminals' });
    expect(notice()).toBeNull();
    cleanup();
    renderView({ ...old(['agents']), machines: async () => ({ machines: [] }) });
    await screen.findByText('There is no such machine in your account.');
    expect(notice()).toBeNull();
  });

  it('a word it does not know is passed over whatever it spells, and the Agent view while that is off', async () => {
    renderView(old(['agents', 'constructor', '__proto__', 'folders']));
    const n = await screen.findByRole('region', { name: 'Terminals restart' });
    expect(n.textContent).toContain('Restarting brings the files panel, and closes');
  });

  it('without a recent sign-in: the step-up, then the dialog again for one more click', async () => {
    const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    ran.mockRejectedValueOnce(new OperationUnsettled('x', true, 'reauth_required'));
    renderView(old(['folders']));
    fireEvent.click(await screen.findByRole('button', { name: 'Restart terminals' }));
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Restart terminals' }),
    );
    await waitFor(() =>
      expect(to).toHaveBeenCalledWith(
        `/auth/step-up?return_to=${encodeURIComponent('/machines/m_1?restart=terminals')}`,
      ),
    );
    to.mockRestore();
    cleanup();
    ran.mockClear();
    history.replaceState(null, '', '/machines/m_1?restart=terminals');
    renderView(old(['folders']));
    await screen.findByRole('alertdialog', { name: 'Restart the terminals on alpha' });
    expect(location.search).toBe('');
    expect(ran).not.toHaveBeenCalled();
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
