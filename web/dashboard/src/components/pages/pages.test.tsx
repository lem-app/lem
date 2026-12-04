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

import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProblemError, type Api } from '@/api/client';
import type { InventoryItem, MachineSummary } from '@/api/types';
import { app, list, machine, renderSignedIn, terminal } from '@/test-utils';
import { AppsPage } from './AppsPage';
import { HomePage, recentTerminals } from './HomePage';
import { TerminalsPage } from './TerminalsPage';

const ALPHA = machine('m_a', 'alpha');
const BETA = machine('m_b', 'beta');

/** `ui` over machines whose lists are `lists` (by machine ID; missing: empty; an Error: unreadable). */
function show(
  ui: ReactNode,
  machines: MachineSummary[],
  lists: Record<string, InventoryItem[] | Error> = {},
  over: Partial<Api> = {},
) {
  return renderSignedIn(ui, {
    api: {
      machines: async () => ({ machines }),
      resources: async (id: string) => {
        const l = lists[id] ?? [];
        if (l instanceof Error) throw l;
        return list(id, l);
      },
      ...over,
    },
  });
}

const cards = (name: 'Apps' | 'Terminals' | 'Stopped terminals') =>
  within(screen.getByRole('list', { name }))
    .getAllByRole('listitem')
    .map((li) => li.querySelector('h3')?.textContent);

beforeEach(() => history.replaceState(null, '', '/'));
afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('recentTerminals', () => {
  it('most recently attached first, never attached last, then the most recently changed; three', () => {
    const e = (id: string, last: number | undefined, updated: number) => ({
      machine: ALPHA,
      item: terminal(id, id, { last_attached_at: last, updated_at: updated }),
    });
    const out = recentTerminals([e('a', undefined, 9), e('b', 5, 1), e('c', 7, 1), e('d', undefined, 10)]);
    expect(out.map((x) => x.item.label)).toEqual(['c', 'b', 'd']);
  });

  it('the stopped ones after the others, however recent', () => {
    const e = (id: string, last: number, state: 'running' | 'exited' = 'running') => ({
      machine: ALPHA,
      item: terminal(id, id, { last_attached_at: last, state }),
    });
    const out = recentTerminals([e('a', 9, 'exited'), e('b', 1), e('c', 8, 'exited'), e('d', 2)]);
    expect(out.map((x) => x.item.label)).toEqual(['d', 'b', 'a']);
  });
});

describe('Home', () => {
  it('with no machine, only the first-machine card', async () => {
    show(<HomePage />, []);
    expect(await screen.findByText('Add your first machine')).toBeTruthy();
    expect(screen.queryByText('Continue working')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Your environment' })).toBeTruthy();
  });

  it('placeholders while the lists are read', () => {
    show(<HomePage />, [ALPHA]);
    expect(screen.getByRole('status', { name: 'Loading terminals' })).toBeTruthy();
    expect(screen.getByRole('status', { name: 'Loading apps' })).toBeTruthy();
    expect(screen.getByRole('status', { name: 'Loading machines' })).toBeTruthy();
  });

  it('three recent terminals, three apps and the machines', async () => {
    show(<HomePage />, [ALPHA, BETA], {
      m_a: [
        terminal('t1', 'one', { last_attached_at: 1 }),
        terminal('t2', 'two', { last_attached_at: 4 }),
        app('a1', 'Grafana', 3000),
        app('a2', 'ollama', 11434),
      ],
      m_b: [
        terminal('t3', 'three', { last_attached_at: 3 }),
        terminal('t4', 'four', { last_attached_at: 2 }),
        app('a3', 'Jupyter', 8888),
        app('a4', 'Vite', 5173),
      ],
    });
    await screen.findByRole('list', { name: 'Apps' });
    expect(cards('Terminals')).toEqual(['two', 'three', 'four']);
    expect(cards('Apps')).toEqual(['Grafana', 'ollama', 'Jupyter']);
    expect(within(screen.getByRole('list', { name: 'Machines' })).getAllByRole('listitem')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'View all' }));
    expect(location.pathname).toBe('/apps');
    fireEvent.click(screen.getByRole('button', { name: 'Open workspace' }));
    expect(location.pathname).toBe('/workspace');
    fireEvent.click(screen.getByRole('button', { name: 'Add machine' }));
    expect(location.pathname).toBe('/enroll');
  });

  it('empty sections say so and offer to make one', async () => {
    show(<HomePage />, [ALPHA]);
    expect(await screen.findByText('No terminals yet.')).toBeTruthy();
    expect(screen.getByText('No apps connected yet.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'New terminal' }));
    expect(screen.getByRole('dialog', { name: 'New terminal' })).toBeTruthy();
  });

  it('names a machine whose list cannot be read', async () => {
    show(<HomePage />, [ALPHA, BETA], {
      m_a: [terminal('t1', 'one')],
      m_b: new ProblemError({ type: 'about:blank', title: 'Conflict', status: 409, code: 'not_reported' }),
    });
    const line = await screen.findByText(/Could not read/);
    expect(line.textContent).toBe('Could not read beta: It has not reported its terminals and apps yet.');
    expect(cards('Terminals')).toEqual(['one']);
  });
});

describe('Apps', () => {
  const lists = {
    m_a: [app('a1', 'Grafana', 3000), app('a2', 'ollama', 11434), terminal('t1', 'shell')],
    m_b: [app('a3', 'Jupyter', 8888)],
  };

  it('every app on every machine, as cards', async () => {
    show(<AppsPage />, [ALPHA, BETA], lists);
    await screen.findByRole('list', { name: 'Apps' });
    expect(cards('Apps')).toEqual(['Grafana', 'ollama', 'Jupyter']);
    expect(screen.getByRole('button', { name: 'Open Grafana' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'More: Grafana' })).toBeTruthy();
  });

  it('filters by name or machine, and by the machine chosen', async () => {
    show(<AppsPage />, [ALPHA, BETA], lists);
    await screen.findByRole('list', { name: 'Apps' });
    const search = screen.getByRole('searchbox', { name: 'Search apps' });
    fireEvent.change(search, { target: { value: 'OLL' } });
    expect(cards('Apps')).toEqual(['ollama']);
    fireEvent.change(search, { target: { value: 'beta' } });
    expect(cards('Apps')).toEqual(['Jupyter']);
    fireEvent.change(search, { target: { value: '' } });
    const pick = screen.getByRole('combobox', { name: 'Machine' }) as HTMLSelectElement;
    expect(pick.options[0]?.textContent).toBe('All machines');
    fireEvent.change(pick, { target: { value: 'm_a' } });
    expect(cards('Apps')).toEqual(['Grafana', 'ollama']);
  });

  it('no match says so; Clear filters shows them all again', async () => {
    show(<AppsPage />, [ALPHA, BETA], lists);
    await screen.findByRole('list', { name: 'Apps' });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search apps' }), { target: { value: 'nope' } });
    expect(screen.getByText('No apps match.')).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Apps' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(cards('Apps')).toHaveLength(3);
  });

  it('none at all says so, without filters', async () => {
    show(<AppsPage />, [ALPHA], { m_a: [terminal('t1', 'shell')] });
    expect(await screen.findByText('No apps connected yet.')).toBeTruthy();
    expect(screen.queryByRole('searchbox')).toBeNull();
  });

  it('with no machine, says where to start', async () => {
    show(<AppsPage />, []);
    expect(await screen.findByText(/No machine yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Connect a machine' }));
    expect(location.pathname).toBe('/enroll');
  });

  it('names a machine whose list cannot be read, and lists the rest', async () => {
    show(<AppsPage />, [ALPHA, BETA], { m_a: lists.m_a, m_b: new Error('Failed to fetch') });
    expect((await screen.findByText(/Could not read/)).textContent).toBe(
      'Could not read beta: Failed to fetch',
    );
    expect(cards('Apps')).toEqual(['Grafana', 'ollama']);
  });

  it('Connect app opens its dialog', async () => {
    show(<AppsPage />, [ALPHA], lists);
    await screen.findByRole('list', { name: 'Apps' });
    fireEvent.click(screen.getByRole('button', { name: 'Connect app' }));
    expect(screen.getByRole('dialog', { name: 'Connect an app' })).toBeTruthy();
  });
});

describe('a machine offline', () => {
  const day = 24 * 3600_000;
  // Listed first: its resources still come after the online machine's.
  const DOWN = machine('m_d', 'down', { online: false, last_seen: Date.now() - 2 * day - 60_000 });
  const lists = {
    m_d: [
      terminal('t9', 'stale', { last_attached_at: 99 }),
      app('a9', 'Old app', 9000),
      terminal('t8', 'gone', { state: 'exited' }),
    ],
    m_a: [terminal('t1', 'shell', { last_attached_at: 1 }), app('a1', 'Grafana', 3000)],
  };
  const card = (name: 'Apps' | 'Terminals' | 'Stopped terminals', label: string) => {
    const li = within(screen.getByRole('list', { name }))
      .getAllByRole('listitem')
      .find((x) => x.querySelector('h3')?.textContent === label);
    if (li === undefined) throw new Error(`no card ${label}`);
    return li;
  };

  it('a terminal says "machine offline" and what it last reported, grey, and cannot be resumed', async () => {
    show(<TerminalsPage />, [DOWN, ALPHA], lists);
    await screen.findByRole('list', { name: 'Terminals' });
    expect(cards('Terminals')).toEqual(['shell', 'stale']);
    const stale = card('Terminals', 'stale');
    expect(stale.textContent).toContain('machine offline');
    expect(stale.textContent).toContain('was running · last seen 2 d ago');
    expect(within(stale).queryByText('running')).toBeNull();
    expect(stale.querySelector('.bg-green-600')).toBeNull();
    expect(stale.querySelector('.animate-ping')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Stopped/ }));
    expect(card('Stopped terminals', 'gone').textContent).toContain('had exited');
    const resume = within(stale).getByRole('button', { name: 'Resume stale' }) as HTMLButtonElement;
    expect(resume.disabled).toBe(true);
    // Details stay one click away.
    fireEvent.click(within(stale).getByRole('button', { name: 'More: stale' }));
    expect(await screen.findByRole('dialog', { name: 'stale' })).toBeTruthy();
    // The online one is as it was.
    expect(card('Terminals', 'shell').textContent).not.toContain('offline');
    expect((screen.getByRole('button', { name: 'Resume shell' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('an app says "machine offline", "was reachable", and cannot be opened', async () => {
    const { workspace } = show(<AppsPage />, [DOWN, ALPHA], lists);
    await screen.findByRole('list', { name: 'Apps' });
    expect(cards('Apps')).toEqual(['Grafana', 'Old app']);
    const old = card('Apps', 'Old app');
    expect(old.textContent).toContain('machine offline');
    expect(old.textContent).toContain('was reachable · last seen 2 d ago');
    expect(old.querySelector('.bg-green-600')).toBeNull();
    const open = within(old).getByRole('button', { name: 'Open Old app' }) as HTMLButtonElement;
    expect(open.disabled).toBe(true);
    fireEvent.click(open);
    expect(workspace.open).not.toHaveBeenCalled();
  });

  it('Home: Continue working leaves its terminals out; its apps come after', async () => {
    show(<HomePage />, [DOWN, ALPHA], lists);
    await screen.findByRole('list', { name: 'Apps' });
    expect(cards('Terminals')).toEqual(['shell']);
    expect(cards('Apps')).toEqual(['Grafana', 'Old app']);
  });

  it('Home: with only offline terminals, Continue working says so', async () => {
    show(<HomePage />, [DOWN], lists);
    expect(await screen.findByText('No terminals on a machine that is online.')).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Terminals' })).toBeNull();
  });
});

describe('Terminals', () => {
  it('every terminal, the list named Terminals; New terminal opens its dialog', async () => {
    show(<TerminalsPage />, [ALPHA, BETA], {
      m_a: [terminal('t1', 'shell'), terminal('t2', 'build', { state: 'exited' })],
      m_b: [terminal('t3', 'logs')],
    });
    await screen.findByRole('list', { name: 'Terminals' });
    expect(cards('Terminals')).toEqual(['shell', 'logs']);
    expect(screen.getByRole('button', { name: 'Resume shell' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Stopped/ }));
    expect(cards('Stopped terminals')).toEqual(['build']);
    expect((screen.getByRole('button', { name: 'Resume build' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search terminals' }), {
      target: { value: 'log' },
    });
    expect(cards('Terminals')).toEqual(['logs']);
    expect(screen.queryByRole('button', { name: /^Stopped/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'New terminal' }));
    expect(screen.getByRole('dialog', { name: 'New terminal' })).toBeTruthy();
  });

  it('stopped ones folded, closed until opened; a failed one in sight; none: no fold', async () => {
    show(<TerminalsPage />, [ALPHA], {
      m_a: [
        terminal('t1', 'shell'),
        terminal('t2', 'build', { state: 'exited' }),
        terminal('t3', 'boot', { state: 'starting' }),
        terminal('t4', 'broke', { state: 'failed' }),
        terminal('t5', 'old', { state: 'lost' }),
      ],
    });
    await screen.findByRole('list', { name: 'Terminals' });
    expect(cards('Terminals')).toEqual(['shell', 'boot', 'broke']);
    const fold = screen.getByRole('button', { name: /^Stopped/ });
    expect(fold.textContent).toBe('Stopped2');
    expect(fold.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('list', { name: 'Stopped terminals' })).toBeNull();
    fireEvent.click(fold);
    expect(cards('Stopped terminals')).toEqual(['build', 'old']);
    cleanup();
    show(<TerminalsPage />, [ALPHA], { m_a: [terminal('t1', 'shell')] });
    await screen.findByRole('list', { name: 'Terminals' });
    expect(screen.queryByRole('button', { name: /^Stopped/ })).toBeNull();
  });

  it('every one stopped: only the fold', async () => {
    show(<TerminalsPage />, [ALPHA], { m_a: [terminal('t2', 'build', { state: 'stopped' })] });
    const fold = await screen.findByRole('button', { name: /^Stopped/ });
    expect(screen.queryByRole('list', { name: 'Terminals' })).toBeNull();
    expect(screen.queryByText('No terminals yet.')).toBeNull();
    fireEvent.click(fold);
    expect(cards('Stopped terminals')).toEqual(['build']);
  });

  it('while searching: every match in the list, stopped or not, no fold; cleared: folded', async () => {
    show(<TerminalsPage />, [ALPHA], {
      m_a: [
        terminal('t1', 'shell'),
        terminal('t2', 'build', { state: 'exited' }),
        terminal('t3', 'build 2', { state: 'stopped' }),
      ],
    });
    await screen.findByRole('list', { name: 'Terminals' });
    const search = screen.getByRole('searchbox', { name: 'Search terminals' });
    // Only stopped ones match: they are shown, never only the fold.
    fireEvent.change(search, { target: { value: 'build' } });
    expect(cards('Terminals')).toEqual(['build', 'build 2']);
    expect(screen.queryByRole('button', { name: /^Stopped/ })).toBeNull();
    fireEvent.change(search, { target: { value: 'alpha' } });
    expect(cards('Terminals')).toEqual(['shell', 'build', 'build 2']);
    expect(screen.queryByRole('button', { name: /^Stopped/ })).toBeNull();
    fireEvent.change(search, { target: { value: ' ' } });
    expect(cards('Terminals')).toEqual(['shell']);
    expect(screen.getByRole('button', { name: /^Stopped/ }).getAttribute('aria-expanded')).toBe('false');
  });

  it('Apps: while searching, an app not connected is shown with the others', async () => {
    show(<AppsPage />, [ALPHA], {
      m_a: [app('a1', 'Grafana', 3000), app('a2', 'Grafana old', 3001, { published: false })],
    });
    await screen.findByRole('list', { name: 'Apps' });
    expect(cards('Apps')).toEqual(['Grafana']);
    expect(screen.getByRole('button', { name: /^Stopped/ })).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search apps' }), { target: { value: 'old' } });
    expect(cards('Apps')).toEqual(['Grafana old']);
    expect(screen.queryByRole('button', { name: /^Stopped/ })).toBeNull();
  });
});
