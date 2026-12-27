// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError, type Api } from '@/api/client';
import type { MachineSummary } from '@/api/types';
import { leavePage } from '@/lib/sharing';
import { backFrom, list, machine, renderSignedIn } from '@/test-utils';
import { MachineList, MachinesSection } from './MachineList';
import { MachineView } from './MachineView';

const DAY = 86_400_000;
const ALPHA = machine('m_1', 'alpha');
const DEAD = machine('m_2', 'old-box', { online: false, last_seen: Date.now() - 12 * DAY });

// As the control plane: a machine that was removed stays in the list, as removed.
function account(...machines: MachineSummary[]) {
  let all = machines;
  return {
    machines: async () => ({ machines: all }),
    resources: async (id: string) => list(id, []),
    revokeMachine: vi.fn(async (id: string) => {
      all = all.map((m) => (m.machine_id === id ? { ...m, status: 'revoked', online: false } : m));
    }),
  } satisfies Partial<Api>;
}

const rows = (name: string) =>
  within(screen.getByRole('list', { name }))
    .getAllByRole('listitem')
    .map((r) => r.textContent);

async function choose(alias: string, item: string) {
  fireEvent.click(await screen.findByRole('button', { name: `More: ${alias}` }));
  fireEvent.click(screen.getByRole('menuitem', { name: item }));
}

beforeEach(() => history.replaceState(null, '', '/machines'));
afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe('the machines page', () => {
  it('lists the offline machines apart, each with when it was last seen', async () => {
    renderSignedIn(<MachinesSection />, { api: account(DEAD, ALPHA) });
    expect(await screen.findByRole('heading', { name: 'Offline' })).toBeTruthy();
    expect(rows('Machines')).toEqual([expect.stringContaining('alpha')]);
    expect(rows('Offline machines')).toEqual([expect.stringMatching(/old-box.*last seen 12 d ago/)]);
  });

  it('has no Offline group while every machine is online', async () => {
    renderSignedIn(<MachinesSection />, { api: account(ALPHA) });
    await screen.findByRole('list', { name: 'Machines' });
    expect(screen.queryByRole('heading', { name: 'Offline' })).toBeNull();
  });
});

describe('removing a machine from its row', () => {
  it('an offline one goes from the list at once, and only once confirmed', async () => {
    const api = account(ALPHA, DEAD);
    renderSignedIn(<MachinesSection />, { api });
    await choose('old-box', 'Remove');
    const ask = screen.getByRole('alertdialog', { name: 'Remove old-box?' });
    expect(ask.textContent).toContain(
      'It leaves your account now and cannot be undone. If it comes back online, Lem stops on it.',
    );
    expect(api.revokeMachine).not.toHaveBeenCalled();
    fireEvent.click(within(ask).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Offline machines' })).toBeNull());
    expect(api.revokeMachine.mock.calls).toEqual([['m_2']]);
    expect(rows('Machines')).toEqual([expect.stringContaining('alpha')]);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('an online one is said to close what is open on it', async () => {
    renderSignedIn(<MachinesSection />, { api: account(ALPHA) });
    await choose('alpha', 'Remove');
    expect(screen.getByRole('alertdialog', { name: 'Remove alpha?' }).textContent).toContain(
      'Its terminals and apps close now, and Lem stops on it. This cannot be undone.',
    );
  });

  it("without a recent sign-in: the step-up of the machine's page, back to the same dialog, nothing removed", async () => {
    const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    const api = account(DEAD);
    const removed = api.revokeMachine.getMockImplementation();
    api.revokeMachine.mockImplementation(async () => {
      throw new ProblemError({
        type: 'about:blank',
        title: 'Recent sign-in required',
        status: 401,
        code: 'reauth_required',
      });
    });
    renderSignedIn(<MachinesSection />, { api });
    await choose('old-box', 'Remove');
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(to).toHaveBeenCalledTimes(1));
    expect(rows('Offline machines')).toHaveLength(1);
    cleanup();

    expect(backFrom(to.mock.calls[0]?.[0] ?? '')).toBe('/machines/m_2?remove=machine');
    api.revokeMachine.mockClear();
    if (removed !== undefined) api.revokeMachine.mockImplementation(removed);
    renderSignedIn(<MachineView machineId="m_2" />, { api });
    const ask = await screen.findByRole('alertdialog', { name: 'Remove old-box?' });
    expect(api.revokeMachine).not.toHaveBeenCalled();
    fireEvent.click(within(ask).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(location.pathname).toBe('/machines'));
    expect(api.revokeMachine.mock.calls).toEqual([['m_2']]);
  });

  it('one that was removed has no menu', async () => {
    renderSignedIn(<MachinesSection />, { api: account(ALPHA, { ...DEAD, status: 'revoked' }) });
    await screen.findByRole('button', { name: 'More: alpha' });
    expect(screen.queryByRole('button', { name: 'More: old-box', hidden: true })).toBeNull();
  });
});

describe('machines not seen for 30 days', () => {
  const lost = (id: string, alias: string, days: number) =>
    machine(id, alias, { online: false, last_seen: Date.now() - days * DAY });
  const OLD = [lost('m_3', 'attic', 31), lost('m_4', 'cellar', 94)];
  const boxes = () => screen.getAllByRole('checkbox') as HTMLInputElement[];

  async function review() {
    fireEvent.click(await screen.findByRole('button', { name: 'Review' }));
    return screen.getByRole('dialog', { name: 'Not seen for 30 days' });
  }

  it('says nothing of one that was seen since', async () => {
    renderSignedIn(<MachinesSection />, { api: account(ALPHA, DEAD) });
    await screen.findByRole('list', { name: 'Offline machines' });
    expect(screen.queryByRole('button', { name: 'Review' })).toBeNull();
  });

  it('are listed unticked, and only those ticked are removed, once Remove is pressed', async () => {
    const api = account(ALPHA, DEAD, ...OLD);
    renderSignedIn(<MachinesSection />, { api });
    expect(await screen.findByText('2 machines not seen for 30 days')).toBeTruthy();
    const d = await review();
    expect(rows('Not seen for 30 days')).toEqual(['atticLast seen 31 d ago', 'cellarLast seen 94 d ago']);
    expect(boxes().map((b) => b.checked)).toEqual([false, false]);
    expect((within(d).getByRole('button', { name: 'Remove' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(d).getByRole('checkbox', { name: /cellar/ }));
    expect(api.revokeMachine).not.toHaveBeenCalled();
    fireEvent.click(within(d).getByRole('button', { name: 'Remove 1 machine' }));
    expect(await screen.findByText('1 machine not seen for 30 days')).toBeTruthy();
    expect(api.revokeMachine.mock.calls).toEqual([['m_4']]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('one that cannot be removed is said to be, and the others are removed', async () => {
    const api = account(...OLD);
    const removes = api.revokeMachine.getMockImplementation();
    api.revokeMachine.mockImplementation(async (id) => {
      if (id === 'm_3') throw new Error('No answer.');
      await removes?.(id);
    });
    renderSignedIn(<MachinesSection />, { api });
    const d = await review();
    for (const b of boxes()) fireEvent.click(b);
    fireEvent.click(within(d).getByRole('button', { name: 'Remove 2 machines' }));
    expect((await within(d).findByRole('alert')).textContent).toBe('No answer.');
    await waitFor(() => expect(rows('Not seen for 30 days')).toEqual([expect.stringContaining('attic')]));
  });

  it('one that is back online is not removed, though it was ticked', async () => {
    const api = account(...OLD);
    const { store } = renderSignedIn(<MachinesSection />, { api });
    const d = await review();
    for (const b of boxes()) fireEvent.click(b);
    api.machines = async () => ({
      machines: OLD.map((m) => (m.alias === 'attic' ? { ...m, online: true } : m)),
    });
    await store.reload();
    fireEvent.click(await within(d).findByRole('button', { name: 'Remove 1 machine' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.revokeMachine.mock.calls).toEqual([['m_4']]);
  });

  it('without a recent sign-in: the step-up, back to the list with nothing ticked or removed', async () => {
    const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    const api = account(...OLD);
    api.revokeMachine.mockImplementation(async () => {
      throw new ProblemError({
        type: 'about:blank',
        title: 'Recent sign-in required',
        status: 401,
        code: 'reauth_required',
      });
    });
    renderSignedIn(<MachinesSection />, { api });
    const d = await review();
    for (const b of boxes()) fireEvent.click(b);
    fireEvent.click(within(d).getByRole('button', { name: 'Remove 2 machines' }));
    await waitFor(() => expect(to).toHaveBeenCalledTimes(1));
    expect(api.revokeMachine).toHaveBeenCalledTimes(1);
    cleanup();

    expect(backFrom(to.mock.calls[0]?.[0] ?? '')).toBe('/machines?review=machines');
    api.revokeMachine.mockClear();
    renderSignedIn(<MachineList />, { api });
    await screen.findByRole('dialog', { name: 'Not seen for 30 days' });
    await waitFor(() => expect(boxes().map((b) => b.checked)).toEqual([false, false]));
    expect(api.revokeMachine).not.toHaveBeenCalled();
  });
});
