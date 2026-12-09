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

import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { createClient, type Fetch } from '../api/client';
import type { SignupUser, Signups } from '../api/types';
import { ApiContext } from '../lib/resource';
import { TokenStore } from '../lib/token';
import { SignupsPage } from './Signups';

const NOW = Date.UTC(2026, 11, 9, 12);

const user = (id: string, email: string, status: SignupUser['status'] = 'active'): SignupUser => ({
  user_id: id,
  user_email: email,
  provider: 'google',
  status,
  created_ms: NOW - 86_400_000,
});

const ALICE = user('u_01JEAAAAAAAAAAAAAAAAAAAAAA', 'alice@example.org');
const BOB = user('u_01JEBBBBBBBBBBBBBBBBBBBBBB', 'bob@example.org', 'disabled');

function signups(over: Partial<Signups>): Signups {
  return {
    now_ms: NOW,
    mode: 'open',
    providers: [
      {
        slug: 'google',
        display_name: 'Google',
        issuer: 'https://accounts.google.com',
        kind: 'oidc',
        email_trusted: true,
      },
    ],
    entries: [],
    entries_truncated: false,
    refused: { recent: [], in_24h: 0, in_7d: 0, kept_max: 1000 },
    without_entry: [ALICE, BOB],
    recent_users: [ALICE, BOB],
    disabled_users: [BOB],
    ...over,
  };
}

const ENTRY: Signups['entries'][number] = {
  id: 'al_01JEAAAAAAAAAAAAAAAAAAAAAA',
  provider: 'google',
  kind: 'email',
  subject: '',
  user_id: '',
  user_email: '',
  user_status: '',
  created_ms: NOW - 30 * 86_400_000,
  bound_ms: null,
  remove_command: 'lem-control admin disallow google <email>',
};

function show(d: Signups) {
  const store = new TokenStore(null);
  store.set('tok');
  const fetch: Fetch = async () => new Response(JSON.stringify(d), { status: 200 });
  render(
    <ApiContext.Provider value={createClient(fetch, store)}>
      <SignupsPage />
    </ApiContext.Provider>,
  );
}

describe('Sign-ups page', () => {
  it('with sign-up open, lists recent sign-ups and disabled users, and no allowlist', async () => {
    show(signups({}));
    const recent = await screen.findByRole('table', { name: 'Recent sign-ups' });
    expect(within(recent).getByText('alice@example.org')).toBeTruthy();
    const disabled = screen.getByRole('table', { name: 'Disabled users' });
    expect(within(disabled).getByText('bob@example.org')).toBeTruthy();
    expect(within(disabled).queryByText('alice@example.org')).toBeNull();
    expect(screen.queryByText(/^Allowlist/)).toBeNull();
    expect(screen.queryByText('Refused sign-ups')).toBeNull();
    expect(screen.queryByText(/^Users no entry admits/)).toBeNull();
    expect(document.body.textContent).not.toMatch(/invite|only allowed accounts/i);
  });

  it('with sign-up open, shows entries and refusals left from an allowlist after the users', async () => {
    show(
      signups({
        entries: [ENTRY],
        refused: {
          recent: [{ id: 7, at_ms: NOW - 3_600_000, network: '192.0.2.0/24' }],
          in_24h: 1,
          in_7d: 1,
          kept_max: 1000,
        },
      }),
    );
    const recent = await screen.findByRole('table', { name: 'Recent sign-ups' });
    const entries = screen.getByRole('table', { name: 'Allowlist entries' });
    expect(recent.compareDocumentPosition(entries) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText('They limit nothing while sign-up is open.')).toBeTruthy();
    expect(screen.getByText('Refused while sign-up was allowlist.')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/invite|only allowed accounts/i);
  });

  it('with an allowlist, keeps the allowlist first, refusals and users no entry admits', async () => {
    show(signups({ mode: 'allowlist', entries: [ENTRY] }));
    await screen.findByRole('table', { name: 'Allowlist entries' });
    expect(screen.getByText('Sign-up is allowlist: only allowed accounts can sign up.')).toBeTruthy();
    expect(screen.getByText('Refused sign-ups')).toBeTruthy();
    expect(screen.getByRole('table', { name: 'Users no entry admits' })).toBeTruthy();
    expect(screen.queryByText('Recent sign-ups')).toBeNull();
    expect(screen.queryByText(/^Disabled users/)).toBeNull();
  });
});
