// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HomePage } from '@/components/pages/HomePage';
import { Sidebar } from '@/components/shell/Sidebar';
import { ToastStore } from '@/lib/toasts';
import type { AgentSession, MachineSessions } from '@/runtime/sessions';
import { aMachine, aSession, aTerminal, FakeSessions, listed } from '@/runtime/test-sessions';
import type { AgentBar, MachineSummary, TerminalItem } from '@/api/types';
import { SidebarSessions } from './SessionList';
import type { Lem } from '@/app-context';
import { fakeWorkspace, list, OpenDialog, renderSignedIn } from '@/test-utils';

type Machines = [MachineSummary, MachineSessions][];

const ALPHA = aMachine('alpha');
const STUDIO = aMachine('studio');
const SIDE = <Sidebar route={{ name: 'home' }} workspaces={0} />;
const SEARCH = <OpenDialog request={{ kind: 'search' }} />;

function show(
  ui: ReactNode,
  machines: Machines | null,
  terminals: Record<string, TerminalItem[]> = {},
  more: { lem?: Partial<Lem>; toasts?: ToastStore } = {},
) {
  const source = machines === null ? null : new FakeSessions(machines);
  const r = renderSignedIn(ui, {
    ...more,
    ...(source === null ? {} : { sessions: source }),
    api: {
      machines: async () => ({ machines: machines === null ? [ALPHA] : machines.map(([m]) => m) }),
      resources: async (id: string) => list(id, terminals[id] ?? []),
      relayUsage: () => Promise.reject(new Error('not asked')),
    },
  });
  return { ...r, source: source as FakeSessions };
}

const homeList = () => screen.findByRole('list', { name: 'Sessions' });
const rows = (ul: HTMLElement) =>
  within(ul)
    .getAllByRole('button')
    .map((b) => b.querySelector('bdi')?.textContent);

const ago = (min: number) => Date.now() - min * 60_000;
const ONE = aSession(ALPHA, 'one', {
  title: 'Fix the login',
  folder: '/home/u/web',
  state: 'idle',
  since: ago(90),
});
const TWO = aSession(STUDIO, 'two', {
  title: 'Move uploads',
  folder: '/srv/api',
  state: 'blocked',
  since: ago(6),
});
const THREE = aSession(ALPHA, 'three', { title: 'Add export', folder: '/home/u/web/', since: ago(12) });
const BOTH: Machines = [
  [ALPHA, listed(ONE, THREE)],
  [STUDIO, listed(TWO)],
];
const many = (n: number, over: Parameters<typeof aSession>[2] = {}) =>
  Array.from({ length: n }, (_, i) =>
    aSession(ALPHA, `s${i}`, { title: `Task ${i}`, state: 'idle', since: ago(i + 1), ...over }),
  );

beforeEach(() => history.replaceState(null, '', '/'));
afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('Sessions on Home', () => {
  it('has those that need the user, then working, then the rest, each with its machine, folder and age', async () => {
    show(<HomePage />, BOTH);
    const ul = await homeList();
    expect(
      within(ul)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual([
      'Move uploads, on studio · api Needs you 6 min',
      'Add export, on alpha · web Working 12 min',
      'Fix the login, on alpha · web Idle 1 h',
    ]);
  });

  it('a press opens the session’s terminal in Workspaces', async () => {
    const { workspace } = show(<HomePage />, BOTH);
    await act(async () => {
      fireEvent.click(within(await homeList()).getByRole('button', { name: /Move uploads/ }));
    });
    expect(workspace.open).toHaveBeenCalledWith(STUDIO.machine_id, 'studio', TWO.terminal);
    expect(location.pathname).toBe('/workspace');
  });

  it('a row under the pointer stays where it is while its session changes', async () => {
    const { source } = show(<HomePage />, BOTH);
    const ul = await homeList();
    fireEvent.pointerEnter(ul);
    act(() =>
      source.set([
        [ALPHA, listed({ ...ONE, state: 'blocked' }, THREE)],
        [STUDIO, listed({ ...TWO, state: 'idle' })],
      ]),
    );
    expect(rows(ul)).toEqual(['Move uploads', 'Add export', 'Fix the login']);
    expect(within(ul).getByRole('button', { name: /Fix the login/ }).textContent).toContain('Needs you');
    fireEvent.pointerLeave(ul);
    expect(rows(ul)).toEqual(['Fix the login', 'Add export', 'Move uploads']);
  });

  it('leaves out idle sessions past the first, until asked, and never one that needs the user or works', async () => {
    show(<HomePage />, [[ALPHA, listed(...many(12))]]);
    const ul = await homeList();
    expect(rows(ul)).toHaveLength(8);
    fireEvent.click(screen.getByRole('button', { name: 'Show all 12' }));
    expect(rows(ul)).toHaveLength(12);
    cleanup();
    show(<HomePage />, [[ALPHA, listed(...many(12, { state: 'blocked' }))]]);
    expect(rows(await homeList())).toHaveLength(12);
  });
});

describe('Continue working on Home', () => {
  const cards = () => screen.queryAllByRole('heading', { level: 3 }).map((h) => h.textContent);

  it('leaves out the terminals shown as sessions, and goes when they are all of them', async () => {
    const { source } = show(<HomePage />, BOTH, {
      [ALPHA.machine_id]: [ONE.terminal, THREE.terminal, aTerminal('build')],
      // Named as a session's terminal on the other machine is: the same id, and not the same terminal.
      [STUDIO.machine_id]: [TWO.terminal, aTerminal('one')],
    });
    await screen.findByRole('list', { name: 'Terminals' });
    expect(cards()).toEqual(['build', 'one']);
    act(() =>
      source.set([
        [ALPHA, listed(ONE, THREE, aSession(ALPHA, 'build'))],
        [STUDIO, listed(TWO, aSession(STUDIO, 'one'))],
      ]),
    );
    expect(cards()).toEqual([]);
    expect(screen.queryByText('Continue working')).toBeNull();
    act(() =>
      source.set([
        [ALPHA, listed()],
        [STUDIO, listed()],
      ]),
    );
    expect(screen.getByText('Continue working')).toBeTruthy();
    expect(cards()).toHaveLength(3);
  });

  it('with no terminal at all, stays and offers one', async () => {
    show(<HomePage />, [[ALPHA, listed()]]);
    expect(await screen.findByText('No terminals yet.')).toBeTruthy();
    expect(screen.getByText('Continue working')).toBeTruthy();
  });
});

describe('a machine that has no list', () => {
  const notes = () => screen.findByRole('list', { name: 'Not listed' });

  it('says so beside the sessions of the others, one line a reason', async () => {
    show(<HomePage />, [
      [ALPHA, { ...listed(ONE), more: true } as MachineSessions],
      [aMachine('attic', { online: false }), { state: 'offline' }],
      [aMachine('den', { online: false }), { state: 'offline' }],
      [aMachine('old'), { state: 'old', needs: 'v0.3.0' }],
      [aMachine('x'), { state: 'asking' }],
      [aMachine('y'), { state: 'unavailable', why: 'failed' }],
      [STUDIO, { ...listed(TWO), why: 'failed' } as MachineSessions],
      [aMachine('loft'), { ...listed(), why: 'limit' } as MachineSessions],
      [aMachine('hut'), { state: 'unavailable', why: 'locked' }],
      [aMachine('nas'), { state: 'unavailable', why: 'locked' }],
    ]);
    expect(
      within(await notes())
        .getAllByRole('listitem')
        .map((l) => l.textContent),
    ).toEqual([
      'alpha has more sessions than are shown.',
      'attic and den are offline.',
      'old needs Lem Engine v0.3.0 or newer to list sessions.',
      'Connecting to x…',
      'Could not connect to y and studio.',
      'Too many machines at once to list loft.',
      'hut and nas are locked. Use your passkey to see their sessions.',
    ]);
    expect(within(await notes()).queryByRole('button')).toBeNull();
  });

  it.each([
    [{ state: 'offline' }, 'alpha is offline.'],
    [{ state: 'old', needs: 'v0.3.0' }, 'alpha needs Lem Engine v0.3.0 or newer to list sessions.'],
    [{ state: 'unavailable', why: 'refused' }, 'alpha does not list sessions.'],
    [{ state: 'unavailable', why: 'locked' }, 'alpha is locked. Use your passkey to see its sessions.'],
    [{ state: 'unavailable', why: 'limit' }, 'Too many machines at once to list alpha.'],
  ] as [MachineSessions, string][])('%o is never "no sessions"', async (is, text) => {
    show(<HomePage />, [[ALPHA, is]]);
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.queryByText(/No sessions/)).toBeNull();
  });

  it('while asked it is loading; only a list with none says there are none', async () => {
    const { source } = show(<HomePage />, [[ALPHA, { state: 'asking' }]]);
    expect(await screen.findByRole('status', { name: 'Loading sessions' })).toBeTruthy();
    expect(screen.queryByText(/No sessions/)).toBeNull();
    act(() => source.set([[ALPHA, listed()]]));
    expect(screen.getByText('No sessions running.')).toBeTruthy();
  });
});

describe('Sessions in the sidebar', () => {
  it('has the same order, with each one’s machine, and opens the same way', async () => {
    const { workspace } = show(SIDE, BOTH);
    const ul = await homeList();
    expect(
      within(ul)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual([
      'Needs you: Move uploads, on studio',
      'Working: Add export, on alpha',
      'Idle: Fix the login, on alpha',
    ]);
    await act(async () => {
      fireEvent.click(within(ul).getByRole('button', { name: /Add export/ }));
    });
    expect(workspace.open).toHaveBeenCalledWith(ALPHA.machine_id, 'alpha', THREE.terminal);
  });

  it('with no machine it takes no room; with many sessions, Home has the rest', async () => {
    history.replaceState(null, '', '/apps');
    const { source } = show(SIDE, []);
    expect(screen.queryByText('Sessions')).toBeNull();
    act(() => source.set([[ALPHA, listed(...many(9))]]));
    expect(rows(await homeList())).toHaveLength(6);
    fireEvent.click(screen.getByRole('button', { name: 'All 9 sessions' }));
    expect(location.pathname).toBe('/');
  });
});

describe('starting one', () => {
  it('the sidebar’s plus opens New session, though none runs yet', async () => {
    show(SIDE, [[ALPHA, listed()]]);
    fireEvent.click(await screen.findByRole('button', { name: 'New session' }));
    expect(await screen.findByRole('dialog', { name: 'New session' })).toBeTruthy();
  });

  it('Home has New session', async () => {
    show(<HomePage />, [[ALPHA, listed()]]);
    fireEvent.click(await screen.findByRole('button', { name: 'New session' }));
    expect(await screen.findByRole('dialog', { name: 'New session' })).toBeTruthy();
  });
});

describe('the session shown in Workspaces', () => {
  it('is marked in the sidebar there, and on no other page', async () => {
    const tab = { id: 'p1', machineId: ALPHA.machine_id, ref: THREE.terminal.ref };
    const workspace = {
      ...fakeWorkspace(),
      snapshot: { waiting: 0, tabs: [tab], full: null, tiles: { workspaces: [], selected: 'p1' } },
    };
    const ui = <SidebarSessions />;
    const marked = async () => {
      const ul = await homeList();
      return [...ul.querySelectorAll('[aria-current] bdi')].map((b) => b.textContent);
    };
    const lem = { workspace } as unknown as Partial<Lem>;
    const sessions = new FakeSessions(BOTH);
    renderSignedIn(ui, { api: { machines: async () => ({ machines: [] }) }, lem, sessions });
    expect(await marked()).toEqual([]);
    cleanup();
    history.replaceState(null, '', '/workspaces');
    renderSignedIn(ui, { api: { machines: async () => ({ machines: [] }) }, lem, sessions });
    expect(await marked()).toEqual(['Add export']);
  });

  it('of several in one terminal, is the one its pane shows', async () => {
    const terminal = aTerminal('herdr');
    const [a, b] = ['Fix the login', 'Add export'].map((title, i) =>
      aSession(ALPHA, 'herdr', { title, terminal, session: `k${i}` }),
    ) as [AgentSession, AgentSession];
    let shows: AgentBar | null = null;
    const heard = new Set<() => void>();
    const host = { agent: () => shows, onAgent: (fn: () => void) => (heard.add(fn), () => heard.delete(fn)) };
    const tab = { id: 'p1', machineId: ALPHA.machine_id, ref: terminal.ref, host };
    const workspace = {
      ...fakeWorkspace(),
      snapshot: { waiting: 0, tabs: [tab], full: null, tiles: { workspaces: [], selected: 'p1' } },
    };
    history.replaceState(null, '', '/workspaces');
    renderSignedIn(<SidebarSessions />, {
      api: { machines: async () => ({ machines: [] }) },
      lem: { workspace } as unknown as Partial<Lem>,
      sessions: new FakeSessions([[ALPHA, listed(a, b)]]),
    });
    const ul = await homeList();
    const marked = () => [...ul.querySelectorAll('[aria-current] bdi')].map((e) => e.textContent);
    const say = (bar: AgentBar | null) =>
      act(() => {
        shows = bar;
        heard.forEach((fn) => fn());
      });
    expect(rows(ul)).toHaveLength(2);
    expect(marked()).toEqual([]);
    say({ state: 'idle', layout: 'agent', session: 'k1' });
    expect(marked()).toEqual(['Add export']);
    say({ state: 'idle', layout: 'terminal', session: 'k0' });
    expect(marked()).toEqual(['Fix the login']);
  });
});

describe('sessions in search', () => {
  it('are found by title, machine or folder, and Enter opens the one chosen though the list changed', async () => {
    const { workspace, source } = show(SEARCH, BOTH);
    const box = await screen.findByRole('combobox', { name: 'Search' });
    const options = () => screen.getAllByRole('option').map((o) => o.querySelector('span')?.textContent);
    fireEvent.change(box, { target: { value: 'web' } });
    expect(options()).toEqual(['Add export', 'Fix the login']);
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    act(() =>
      source.set([
        [ALPHA, listed({ ...ONE, state: 'blocked' }, THREE)],
        [STUDIO, listed(TWO)],
      ]),
    );
    expect(options()).toEqual(['Add export', 'Fix the login']);
    act(() => source.set([[ALPHA, listed(ONE)]]));
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter' });
    });
    expect(workspace.open).toHaveBeenCalledWith(ALPHA.machine_id, 'alpha', ONE.terminal);
  });
});

describe('a press that opens nothing', () => {
  it.each([
    ['Home', <HomePage key="h" />, 'button'],
    ['the sidebar', SIDE, 'button'],
    ['search', SEARCH, 'option'],
  ] as [string, ReactNode, string][])('is said in %s', async (_, ui, role) => {
    const open = vi.fn(() => Promise.reject(new Error('no connection')));
    show(
      ui,
      BOTH,
      {},
      {
        lem: { workspace: { ...fakeWorkspace(), open } as unknown as Lem['workspace'] },
        toasts: new ToastStore(),
      },
    );
    const row = await screen.findByRole(role, { name: /Move uploads/ });
    await act(async () => {
      fireEvent.click(row);
    });
    expect(open).toHaveBeenCalled();
    expect(screen.getByTestId('toast').textContent).toContain("Couldn't open the session. Try again.");
  });
});

describe('a title that ends in another machine’s name', () => {
  it.each([
    ['Home', <HomePage key="h" />, 'button'],
    ['the sidebar', SIDE, 'button'],
    ['search', SEARCH, 'option'],
  ] as [string, ReactNode, string][])('is read apart from the machine in %s', async (_, ui, role) => {
    show(ui, [[ALPHA, listed(aSession(ALPHA, 'one', { title: 'Deploy to studio' }))]]);
    expect(await screen.findByRole(role, { name: /Deploy to studio ?, on alpha/ })).toBeTruthy();
  });
});

describe('a hostile title and folder', () => {
  const BAD = `<img src=x onerror=alert(1)>\u202e\u200b\u0007\n“quoted”|${'long '.repeat(100)}`;
  const hostile: Machines = [
    [
      ALPHA,
      listed(
        aSession(ALPHA, 'one', { title: BAD, folder: `/srv/${BAD.replace(/\//g, '')}x`, state: 'blocked' }),
      ),
    ],
  ];

  it.each([
    ['Home', <HomePage key="h" />, 'button'],
    ['the sidebar', SIDE, 'button'],
    ['search', SEARCH, 'option'],
  ] as [string, ReactNode, string][])('is short, visible text only in %s', async (_, ui, role) => {
    const { baseElement } = show(ui, hostile);
    const row = await screen.findByRole(role, { name: /onerror/ });
    const shown = [...row.querySelectorAll('bdi')].map((b) => b.textContent ?? '');
    expect(shown.length).toBeGreaterThan(0);
    for (const t of shown) {
      expect(t).toMatch(/^<img src=x onerror=alert\(1\)>/);
      expect(t.length).toBeLessThanOrEqual(120);
      expect(t).not.toMatch(/[\p{Cc}\p{Cf}“”|]/u);
    }
    expect(baseElement.querySelector('img')).toBeNull();
  });

  it('with nothing left to show, the terminal’s own name stands for it', async () => {
    show(<HomePage />, [[ALPHA, listed(aSession(ALPHA, 'shell', { title: '\u202e\u200b' }))]]);
    expect(rows(await homeList())).toEqual(['shell']);
  });
});

describe('with the Agent view off', () => {
  it('nothing of sessions is on Home, in the sidebar or in search', async () => {
    show(
      <>
        {SIDE}
        <HomePage />
        {SEARCH}
      </>,
      null,
    );
    await screen.findByRole('option', { name: /alpha/ });
    expect(document.body.textContent).not.toMatch(/session/i);
    expect(screen.getByRole('combobox', { name: 'Search' }).getAttribute('placeholder')).toBe(
      'Apps, terminals, machines, pages',
    );
    expect(screen.queryByLabelText(/session/i)).toBeNull();
  });
});
