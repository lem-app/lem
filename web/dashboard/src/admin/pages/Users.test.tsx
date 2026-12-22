// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClient, type Fetch } from '../api/client';
import type { Paged, UserRow } from '../api/types';
import { ApiContext } from '../lib/resource';
import { TokenStore } from '../lib/token';
import { UsersPage } from './Users';

const NOW = Date.UTC(2026, 11, 6, 12);

const row = (id: string, email: string): UserRow => ({
  id,
  email,
  provider: 'idp',
  status: 'active',
  created_ms: NOW - 86_400_000,
  last_seen_ms: null,
  machines: 1,
  sessions_live: 0,
  relay_month_bytes: 0,
  plan: 'free',
});

function held(): TokenStore {
  const s = new TokenStore(null);
  s.set('tok');
  return s;
}

function fake(seen: string[]): Fetch {
  return async (url) => {
    seen.push(url);
    const all = [
      row('u_01JEAAAAAAAAAAAAAAAAAAAAAA', 'user@example.org'),
      row('u_01JEBBBBBBBBBBBBBBBBBBBBBB', ''),
    ];
    const email = new URL(url, 'http://127.0.0.1').searchParams.get('email');
    const items = email === null ? all : all.filter((u) => u.email.includes(email));
    const page: Paged<UserRow> = { now_ms: NOW, items, total: items.length, offset: 0, limit: 50 };
    return new Response(JSON.stringify(page), { status: 200 });
  };
}

describe('Users page', () => {
  afterEach(() => {
    vi.useRealTimers();
    history.replaceState(null, '', '/');
  });

  it('shows each user’s email beside the id, and searches by email without putting it in the URL', async () => {
    history.replaceState(null, '', '/admin/users');
    const seen: string[] = [];
    render(
      <ApiContext.Provider value={createClient(fake(seen), held())}>
        <UsersPage />
      </ApiContext.Provider>,
    );
    const table = await screen.findByRole('table', { name: 'Users' });
    const headers = within(table)
      .getAllByRole('columnheader')
      .map((h) => h.textContent);
    expect(headers.slice(0, 2)).toEqual(['User', 'Email']);
    expect(within(table).getByText('user@example.org')).toBeTruthy();
    expect(within(table).getAllByRole('row')).toHaveLength(3);

    // The search waits for a pause in the typing, on this test's clock: on the machine's own, a
    // busy one can use up the wait below before the search has begun.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fireEvent.change(screen.getByLabelText('Search by email'), { target: { value: 'example.org' } });
    act(() => vi.advanceTimersByTime(299));
    expect(seen).toHaveLength(1);
    act(() => vi.advanceTimersByTime(1));
    expect(seen).toHaveLength(2);
    vi.useRealTimers();
    await waitFor(() =>
      expect(within(screen.getByRole('table', { name: 'Users' })).getAllByRole('row')).toHaveLength(2),
    );
    expect(seen.at(-1)).toContain('email=example.org');
    expect(location.href).not.toContain('example');
  });
});
