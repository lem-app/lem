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

  it('Home: Continue working leaves its terminals out; its apps come after', async () => {
    show(<HomePage />, [DOWN, ALPHA], lists);
    await screen.findByRole('list', { name: 'Apps' });
    expect(cards('Terminals')).toEqual(['shell']);
    expect(cards('Apps')).toEqual(['Grafana', 'Old app']);
  });
});

describe('Terminals', () => {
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
});
