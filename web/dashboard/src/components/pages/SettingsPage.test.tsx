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

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { LemContext, type Lem } from '@/app-context';
import { HttpApi, type Api } from '@/api/client';
import type { MachineNotice, RelayUsageResponse, SessionListResponse } from '@/api/types';
import { noticeText } from '@/components/MachineNotices';
import { SettingsPage } from './SettingsPage';

const NOW = Date.now();

const LIST: SessionListResponse = {
  provider: 'GitHub',
  sessions: [
    {
      session_id: 'sd_AAAAAAAAAAAAAAAAAAAA',
      signed_in_at: NOW - 60_000,
      network: '203.0.113.0/24',
      current: false,
    },
    {
      session_id: 'sd_BBBBBBBBBBBBBBBBBBBB',
      signed_in_at: NOW - 3_600_000,
      agent: 'Firefox on Linux',
      current: true,
    },
  ],
};

const at = Date.UTC(2026, 10, 28, 12, 0);
const REKEYED: MachineNotice = {
  seq: 42,
  kind: 'rekeyed',
  machine_id: 'm_1',
  alias: 'build box',
  at,
  network: '198.51.100.0/24',
};
const ADDED: MachineNotice = { seq: 41, kind: 'added', machine_id: 'm_2', alias: 'laptop', at };

function renderWith({
  sessions = async () => LIST,
  relayUsage = async () => null,
  signOut = () => {},
  signOutEverywhere = async () => {},
  email = 'ada@example.com' as string | null,
}: {
  sessions?: () => Promise<SessionListResponse>;
  relayUsage?: () => Promise<RelayUsageResponse | null>;
  signOut?: () => void;
  signOutEverywhere?: () => Promise<void>;
  email?: string | null;
} = {}) {
  const lem = {
    api: { sessions, relayUsage } as unknown as Api,
    session: {
      user: {
        id: 'u_1',
        issuer: 'https://id.example',
        name: 'Ada Lovelace',
        ...(email !== null ? { email } : {}),
      },
      tenant: { id: 't_1', name: 'Ada' },
    },
    signOut,
    signOutEverywhere,
  } as unknown as Lem;
  return render(
    <LemContext.Provider value={lem}>
      <SettingsPage />
    </LemContext.Provider>,
  );
}

const headings = () => screen.getAllByRole('heading').map((h) => h.textContent);

afterEach(cleanup);

describe('Settings & security', () => {
  it('has Account, Sign-ins and Machine changes, in that order, and no relay part without an allowance', async () => {
    let asked = false;
    renderWith({
      relayUsage: async () => {
        asked = true;
        return null;
      },
    });
    await screen.findByRole('list', { name: 'Sessions' });
    await waitFor(() => expect(asked).toBe(true));
    expect(headings()).toEqual(['Settings & security', 'Account', 'Sign-ins', 'Machine changes']);
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('shows the account: name, email, provider, and signs this browser out', async () => {
    const calls: string[] = [];
    renderWith({ signOut: () => calls.push('out') });
    const account = screen.getByRole('region', { name: 'Account' });
    expect(account.textContent).toContain('Ada Lovelace');
    expect(account.textContent).toContain('ada@example.com');
    expect(within(account).getByText('AL', { exact: true })).toBeTruthy();
    expect(await within(account).findByText('Signed in with GitHub.')).toBeTruthy();
    // Never a second button named exactly "Sign out" (the shell has that one).
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
    fireEvent.click(within(account).getByRole('button', { name: 'Sign out of this browser' }));
    expect(calls).toEqual(['out']);
  });

  it('an account without an email shows none', async () => {
    renderWith({ email: null });
    await screen.findByText('Signed in with GitHub.');
    expect(screen.getByRole('region', { name: 'Account' }).textContent).not.toContain('@');
  });

  it('lists every live session by its public ID, marks this one, and offers no per-session sign-out', async () => {
    renderWith();
    const list = await screen.findByRole('list', { name: 'Sessions' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toMatch(/Unknown browser, from 203\.0\.113\.0\/24/);
    expect(items[0]?.textContent).toContain('sd_AAAAAAAAAAAAAAAAAAAA');
    expect(within(items[0] as HTMLElement).queryByText('This session')).toBeNull();
    expect(items[1]?.textContent).toMatch(/Firefox on Linux, from an unknown network/);
    expect(within(items[1] as HTMLElement).getByText('This session')).toBeTruthy();
    expect(within(list).queryAllByRole('button')).toHaveLength(0);
    expect(screen.getByText('2 active')).toBeTruthy();
  });

  it('signs out everywhere only after it is confirmed, and says why it failed', async () => {
    const calls: string[] = [];
    renderWith({
      signOutEverywhere: async () => {
        calls.push('everywhere');
        throw new Error('Sign out everywhere failed: 500');
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
    expect(calls).toEqual([]);
    const dialog = screen.getByRole('alertdialog', { name: 'Sign out everywhere' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Sign out of every session' }));
    await waitFor(() => expect(calls).toEqual(['everywhere']));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('failed: 500'));
  });

  it('Cancel closes the confirmation without signing out', async () => {
    const calls: string[] = [];
    renderWith({ signOutEverywhere: async () => void calls.push('everywhere') });
    await screen.findByRole('list', { name: 'Sessions' });
    fireEvent.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
    fireEvent.click(
      within(screen.getByRole('alertdialog', { name: 'Sign out everywhere' })).getByRole('button', {
        name: 'Cancel',
      }),
    );
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(calls).toEqual([]);
  });

  it('lists every machine change, dismissed or not, and what to do if it was not you', async () => {
    renderWith({
      sessions: async () => ({ ...LIST, machine_changes: [REKEYED, ADDED], machine_changes_more: true }),
    });
    const items = within(await screen.findByRole('list', { name: 'Machine changes' })).getAllByRole(
      'listitem',
    );
    expect(items.map((i) => i.textContent)).toEqual([noticeText(REKEYED), noticeText(ADDED)]);
    expect(items[1]?.textContent).toMatch(/^Machine laptop approved /);
    expect(screen.getByText('The 2 most recent.')).toBeTruthy();
    expect(screen.getByText(/^Not you\? Remove the machine, sign out everywhere/)).toBeTruthy();
  });

  it('says None when no machine changed', async () => {
    renderWith();
    const part = screen.getByRole('region', { name: 'Machine changes' });
    await waitFor(() => expect(within(part).getByText('None.')).toBeTruthy());
    expect(within(part).queryByRole('list')).toBeNull();
  });

  it('says when the lists cannot be read', async () => {
    renderWith({
      sessions: async () => {
        throw new Error('Sessions failed: 500');
      },
    });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Sessions failed: 500'));
    expect(screen.getByText('Not shown: the list could not be read.')).toBeTruthy();
  });

  it('shows each relay allowance, own machines and shared with you, as a sentence and a bar', async () => {
    renderWith({
      relayUsage: async () => ({
        own: { used: 5_000_000_000, allowance: 20_000_000_000 },
        shared: { used: 20_000_000_000, allowance: 20_000_000_000 },
        resets_at: Date.UTC(2026, 11, 1),
      }),
    });
    const part = await screen.findByRole('region', { name: 'Relay usage' });
    expect(within(part).getByTestId('relay-usage-own').textContent).toBe('Your machines: 5 of 20 GB.');
    expect(within(part).getByRole('status').textContent).toContain(
      'Shared with you: relay allowance used up. Direct only until 1 December.',
    );
    const bar = within(part).getByRole('progressbar', { name: 'Relay used: your machines' });
    expect(bar.getAttribute('aria-valuetext')).toBe('5 of 20 GB');
    expect(within(part).getByRole('progressbar', { name: 'Relay used: shared with you' })).toBeTruthy();
    expect(within(part).getByTestId('relay-resets').textContent).toBe('Resets 1 December.');
    expect(headings().at(-1)).toBe('Relay usage');
  });
});

describe('the sign-out-everywhere client', () => {
  it('logoutAll posts an empty body to /auth/logout-all and expects 204', async () => {
    const seen: { url: string; init?: RequestInit }[] = [];
    const api = new HttpApi(async (url, init) => {
      seen.push({ url, init });
      return new Response(null, { status: 204 });
    }).forUser('u_1', () => {});
    await api.logoutAll();
    expect(seen[0]?.url).toBe('/auth/logout-all');
    expect(seen[0]?.init?.method).toBe('POST');
    expect(seen[0]?.init?.body).toBeUndefined();
  });
});
