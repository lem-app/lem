// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError, type Api } from '@/api/client';
import type { MachineSummary, ResourceListResponse } from '@/api/types';
import { ARM_MS } from '@/lib/arming';
import { leavePage } from '@/lib/sharing';
import { backFrom, list, machine, renderSignedIn } from '@/test-utils';
import { MachineList, MachinesSection } from './MachineList';
import { MachineView } from './MachineView';

const DAY = 86_400_000;
const ALPHA = machine('m_1', 'alpha');
const DEAD = machine('m_2', 'old-box', { online: false, last_seen: Date.now() - 12 * DAY });

const refusal = (status: number, code: 'conflict' | 'reauth_required') =>
  new ProblemError({ type: 'about:blank', title: code, status, code });

// As the control plane: a machine that was removed stays in the list, as removed, and one seen after
// the time the request names is not removed.
function account(...machines: MachineSummary[]) {
  let all = machines;
  const change = (id: string, to: Partial<MachineSummary>) => {
    all = all.map((m) => (m.machine_id === id ? { ...m, ...to } : m));
  };
  return {
    machines: async () => ({ machines: all }),
    resources: async (id: string): Promise<ResourceListResponse> => list(id, []),
    revokeMachine: vi.fn(async (id: string, lastSeen?: number) => {
      const m = all.find((x) => x.machine_id === id);
      if (lastSeen !== undefined && (m?.online || (m?.last_seen ?? 0) !== lastSeen))
        throw refusal(409, 'conflict');
      change(id, { status: 'revoked', online: false });
    }),
    comesOnline: (id: string) => change(id, { online: true, last_seen: Date.now() }),
  } satisfies Partial<Api> & Record<string, unknown>;
}

function gate() {
  let open = () => {};
  const opened = new Promise<void>((done) => (open = done));
  return { opened, open: () => act(async () => open()) };
}

const searchKey = () => fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
const disabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled;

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

  it('says that nobody gets in on a machine whose Lem is older than its state', async () => {
    renderSignedIn(<MachinesSection />, { api: account(ALPHA, machine('m_3', 'back', { outdated: true })) });
    await screen.findByRole('list', { name: 'Machines' });
    const [alpha, back] = rows('Machines');
    expect(back).toContain('Cannot be opened until Lem is updated on it');
    expect(alpha).not.toContain('Cannot be opened');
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
      'It leaves your account now. This cannot be undone. If it comes back online, Lem stops on it.',
    );
    expect(api.revokeMachine).not.toHaveBeenCalled();
    fireEvent.click(within(ask).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Offline machines' })).toBeNull());
    expect(api.revokeMachine.mock.calls).toEqual([['m_2', undefined]]);
    expect(rows('Machines')).toEqual([expect.stringContaining('alpha')]);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('an online one is said to be disconnected, not to have its programs stopped', async () => {
    renderSignedIn(<MachinesSection />, { api: account(ALPHA) });
    await choose('alpha', 'Remove');
    expect(screen.getByRole('alertdialog', { name: 'Remove alpha?' }).textContent).toContain(
      'It leaves your account now. This cannot be undone. Lem disconnects from it and stops there. Programs in its terminals may keep running.',
    );
  });

  it("without a recent sign-in: the step-up of the machine's page, back to the same dialog, nothing removed", async () => {
    const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    const api = account(DEAD);
    const removed = api.revokeMachine.getMockImplementation();
    api.revokeMachine.mockImplementation(async () => {
      throw refusal(401, 'reauth_required');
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
    expect(api.revokeMachine.mock.calls).toEqual([['m_2', undefined]]);
  });

  it('one that came online since the list was read is asked about as online', async () => {
    const api = account(DEAD);
    renderSignedIn(<MachinesSection />, { api });
    await screen.findByRole('button', { name: 'More: old-box' });
    api.comesOnline('m_2');
    await choose('old-box', 'Remove');
    await waitFor(() =>
      expect(screen.getByRole('alertdialog').textContent).toContain(
        'Lem disconnects from it and stops there.',
      ),
    );
  });

  it('words that change under a press take none until they were there to be read', async () => {
    const api = account(DEAD);
    renderSignedIn(<MachinesSection />, { api });
    await screen.findByRole('button', { name: 'More: old-box' });
    api.comesOnline('m_2');
    await choose('old-box', 'Remove');
    await waitFor(() => expect(screen.getByRole('alertdialog').textContent).toContain('Lem disconnects'));
    const remove = screen.getByRole('button', { name: 'Remove' });
    expect(disabled(remove)).toBe(true);
    await waitFor(() => expect(disabled(remove)).toBe(false), { timeout: 2 * ARM_MS });
    fireEvent.click(remove);
    await waitFor(() => expect(api.revokeMachine.mock.calls).toEqual([['m_2', undefined]]));
  });

  it('one that comes online while it is asked about is removed: it was asked for by name', async () => {
    const api = account(DEAD);
    renderSignedIn(<MachinesSection />, { api });
    await choose('old-box', 'Remove');
    await act(async () => {});
    api.comesOnline('m_2');
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.queryByRole('button', { name: 'More: old-box' })).toBeNull();
  });

  it('opens on Cancel; while it waits, nothing presses again, closes it or takes its place', async () => {
    const api = account(DEAD);
    const g = gate();
    api.revokeMachine.mockImplementation(async () => {
      await g.opened;
      throw new Error('No answer.');
    });
    renderSignedIn(<MachinesSection />, { api });
    await choose('old-box', 'Remove');
    const ask = screen.getByRole('alertdialog', { name: 'Remove old-box?' });
    expect(document.activeElement).toBe(within(ask).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(within(ask).getByRole('button', { name: 'Remove' }));
    expect(disabled(within(ask).getByRole('button', { name: 'Removing…' }))).toBe(true);
    expect(disabled(within(ask).getByRole('button', { name: 'Cancel' }))).toBe(true);
    fireEvent(ask, new Event('cancel', { cancelable: true }));
    searchKey();
    expect(screen.getByRole('alertdialog', { name: 'Remove old-box?' })).toBe(ask);
    await g.open();
    expect(within(ask).getByRole('alert').textContent).toBe('No answer.');
    searchKey();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Search' })).toBeTruthy();
  });

  it('from Home it closes and Home stays', async () => {
    history.replaceState(null, '', '/');
    // Its list still has the machine: the question goes by itself, not with the row.
    const api = { ...account(ALPHA), revokeMachine: vi.fn(async () => {}) };
    renderSignedIn(<MachinesSection />, { api });
    await choose('alpha', 'Remove');
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(location.pathname).toBe('/');
  });

  it('stays when the list cannot be read again', async () => {
    const api = account(DEAD);
    renderSignedIn(<MachinesSection />, { api });
    await screen.findByRole('button', { name: 'More: old-box' });
    api.machines = async () => {
      throw new Error('No answer.');
    };
    await choose('old-box', 'Remove');
    await screen.findByRole('button', { name: 'Try again', hidden: true });
    expect(screen.getByRole('alertdialog', { name: 'Remove old-box?' })).toBeTruthy();
  });

  it('one removed elsewhere meanwhile is not asked about', async () => {
    const api = account(DEAD);
    renderSignedIn(<MachinesSection />, { api });
    await screen.findByRole('button', { name: 'More: old-box' });
    await api.revokeMachine('m_2');
    await choose('old-box', 'Remove');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('Open leads to its page, and Rename asks for its new name', async () => {
    renderSignedIn(<MachinesSection />, { api: account(DEAD) });
    await choose('old-box', 'Rename');
    expect(screen.getByRole('dialog').textContent).toContain('Rename');
    expect(screen.getByDisplayValue('old-box')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await choose('old-box', 'Open');
    expect(location.pathname).toBe('/machines/m_2');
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
  const ATTIC = lost('m_3', 'attic', 31);
  const CELLAR = lost('m_4', 'cellar', 94);
  const OLD = [ATTIC, CELLAR];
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
    expect(api.revokeMachine.mock.calls).toEqual([['m_4', CELLAR.last_seen]]);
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
    expect(api.revokeMachine.mock.calls).toEqual([['m_4', CELLAR.last_seen]]);
  });

  const tickAll = () => {
    for (const b of boxes()) fireEvent.click(b);
  };
  const SKIPPED = 'atticIt has been online since, so it was not removed.';

  it('one that is online by the press is not asked for, though the list on the page is older', async () => {
    const api = account(...OLD);
    renderSignedIn(<MachinesSection />, { api });
    const d = await review();
    tickAll();
    api.comesOnline('m_3');
    fireEvent.click(within(d).getByRole('button', { name: 'Remove 2 machines' }));
    await waitFor(() => expect(rows('Not seen for 30 days')).toEqual([SKIPPED]));
    expect(api.revokeMachine.mock.calls).toEqual([['m_4', CELLAR.last_seen]]);
    expect(boxes().map((b) => [b.checked, b.disabled])).toEqual([[false, true]]);
    expect(disabled(within(d).getByRole('button', { name: 'Cancel' }))).toBe(false);
  });

  it('one the page learns is online while another is being removed is not asked for', async () => {
    const api = account(CELLAR, ATTIC);
    const removes = api.revokeMachine.getMockImplementation();
    const g = gate();
    api.revokeMachine.mockImplementation(async (id, lastSeen) => {
      await g.opened;
      await removes?.(id, lastSeen);
    });
    const { store } = renderSignedIn(<MachinesSection />, { api });
    const d = await review();
    tickAll();
    fireEvent.click(within(d).getByRole('button', { name: 'Remove 2 machines' }));
    await waitFor(() => expect(api.revokeMachine).toHaveBeenCalledTimes(1));
    api.comesOnline('m_3');
    await act(() => store.reload());
    expect(rows('Not seen for 30 days')).toHaveLength(2);
    await g.open();
    await waitFor(() => expect(rows('Not seen for 30 days')).toEqual([SKIPPED]));
    expect(api.revokeMachine.mock.calls).toEqual([['m_4', CELLAR.last_seen]]);
  });

  it('one that comes online with its own request on the way is refused, and its row says so', async () => {
    const api = account(ATTIC);
    const removes = api.revokeMachine.getMockImplementation();
    api.revokeMachine.mockImplementation(async (id, lastSeen) => {
      api.comesOnline(id);
      await removes?.(id, lastSeen);
    });
    renderSignedIn(<MachinesSection />, { api });
    const d = await review();
    tickAll();
    fireEvent.click(within(d).getByRole('button', { name: 'Remove 1 machine' }));
    await waitFor(() => expect(rows('Not seen for 30 days')).toEqual([SKIPPED]));
    expect(api.revokeMachine.mock.calls).toEqual([['m_3', ATTIC.last_seen]]);
  });

  it('one that is listed offline and always seen since is kept, and its own row removes it', async () => {
    const api = account(ATTIC);
    const removes = api.revokeMachine.getMockImplementation();
    api.revokeMachine.mockImplementation(async (id, lastSeen) => {
      if (lastSeen !== undefined) throw refusal(409, 'conflict');
      await removes?.(id);
    });
    renderSignedIn(<MachinesSection />, { api });
    const d = await review();
    tickAll();
    fireEvent.click(within(d).getByRole('button', { name: 'Remove 1 machine' }));
    await waitFor(() => expect(rows('Not seen for 30 days')).toEqual([SKIPPED]));
    fireEvent.click(within(d).getByRole('button', { name: 'Cancel' }));
    expect(rows('Offline machines')).toEqual([expect.stringContaining('attic')]);
    await choose('attic', 'Remove');
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Offline machines' })).toBeNull());
  });

  it('none is asked for when the list cannot be read at the press', async () => {
    const api = account(ATTIC);
    renderSignedIn(<MachinesSection />, { api });
    const d = await review();
    tickAll();
    api.machines = async () => {
      throw new Error('No answer.');
    };
    fireEvent.click(within(d).getByRole('button', { name: 'Remove 1 machine' }));
    expect((await within(d).findByRole('alert')).textContent).toBe('No answer.');
    expect(api.revokeMachine).not.toHaveBeenCalled();
  });

  it('opens on Cancel; while it waits, nothing changes the ticks, closes it or takes its place', async () => {
    const api = account(...OLD);
    const g = gate();
    api.revokeMachine.mockImplementation(async () => {
      await g.opened;
      throw new Error('No answer.');
    });
    renderSignedIn(<MachinesSection />, { api });
    const d = await review();
    expect(document.activeElement).toBe(within(d).getByRole('button', { name: 'Cancel' }));
    tickAll();
    fireEvent.click(within(d).getByRole('button', { name: 'Remove 2 machines' }));
    expect(disabled(within(d).getByRole('button', { name: 'Removing…' }))).toBe(true);
    expect(disabled(within(d).getByRole('button', { name: 'Cancel' }))).toBe(true);
    expect(boxes().map((b) => b.disabled)).toEqual([true, true]);
    fireEvent(d, new Event('cancel', { cancelable: true }));
    searchKey();
    expect(screen.getByRole('dialog', { name: 'Not seen for 30 days' })).toBe(d);
    // What a machine has on it is slow to read: the outcome does not wait for it.
    api.resources = () => new Promise(() => {});
    await g.open();
    await waitFor(() => expect(within(d).getAllByRole('alert')).toHaveLength(2));
    expect(disabled(within(d).getByRole('button', { name: 'Cancel' }))).toBe(false);
    expect(boxes().map((b) => b.checked)).toEqual([true, true]);
  });

  it('without a recent sign-in: the step-up, back to the list with nothing ticked or removed', async () => {
    const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    const api = account(...OLD);
    api.revokeMachine.mockImplementation(async () => {
      throw refusal(401, 'reauth_required');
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
