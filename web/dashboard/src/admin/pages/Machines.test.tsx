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

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { createClient, type Fetch } from '../api/client';
import type { MachineRow, Machines } from '../api/types';
import { ApiContext } from '../lib/resource';
import { TokenStore } from '../lib/token';
import { MachinesPage } from './Machines';

const NOW = Date.UTC(2026, 11, 6, 12);
const HOSTILE = '<img src=x onerror=alert(1)>';

const row = (id: string, name: string, owner: string, ownerEmail: string): MachineRow => ({
  id,
  name,
  owner_user_id: owner,
  owner_email: ownerEmail,
  status: 'active',
  online: false,
  engine_version: 'v0.1.6',
  behind: false,
  key_version: 1,
  enrolled_ms: NOW - 86_400_000,
  last_seen_ms: null,
  revoked_ms: null,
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
      row('m_01JEAAAAAAAAAAAAAAAAAAAAAA', 'studio', 'u_01JEAAAAAAAAAAAAAAAAAAAAAA', 'user@example.org'),
      row('m_01JEBBBBBBBBBBBBBBBBBBBBBB', HOSTILE, 'u_01JEBBBBBBBBBBBBBBBBBBBBBB', ''),
      // An owner who is gone: the id alone.
      row('m_01JECCCCCCCCCCCCCCCCCCCCCC', '', 'u_01JECCCCCCCCCCCCCCCCCCCCCC', ''),
    ];
    const search = new URL(url, 'http://127.0.0.1').searchParams.get('search');
    const items =
      search === null ? all : all.filter((m) => m.name.includes(search) || m.owner_email.includes(search));
    const page: Machines = {
      now_ms: NOW,
      items,
      total: items.length,
      offset: 0,
      limit: 50,
      versions: [],
      latest_engine_version: '',
    };
    return new Response(JSON.stringify(page), { status: 200 });
  };
}

describe('Machines page', () => {
  afterEach(() => history.replaceState(null, '', '/'));

  it('shows each machine’s name and its owner’s email, and searches them without putting the text in the URL', async () => {
    history.replaceState(null, '', '/admin/machines');
    const seen: string[] = [];
    render(
      <ApiContext.Provider value={createClient(fake(seen), held())}>
        <MachinesPage />
      </ApiContext.Provider>,
    );
    const table = await screen.findByRole('table', { name: 'Machines' });
    const headers = within(table)
      .getAllByRole('columnheader')
      .map((h) => h.textContent);
    expect(headers.slice(0, 3)).toEqual(['Machine', 'Name', 'Owner']);
    expect(within(table).getByText('studio')).toBeTruthy();
    expect(within(table).getByText('user@example.org')).toBeTruthy();
    expect(within(table).getAllByRole('row')).toHaveLength(4);

    fireEvent.change(screen.getByLabelText('Search by name or owner email'), {
      target: { value: 'example.org' },
    });
    await waitFor(() =>
      expect(within(screen.getByRole('table', { name: 'Machines' })).getAllByRole('row')).toHaveLength(2),
    );
    expect(seen.at(-1)).toContain('search=example.org');
    expect(location.href).not.toContain('example');
  });

  it('[secure] shows a name made of markup as text, never as markup', async () => {
    history.replaceState(null, '', '/admin/machines');
    const { container } = render(
      <ApiContext.Provider value={createClient(fake([]), held())}>
        <MachinesPage />
      </ApiContext.Provider>,
    );
    const table = await screen.findByRole('table', { name: 'Machines' });
    expect(within(table).getByText(HOSTILE)).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
  });
});
