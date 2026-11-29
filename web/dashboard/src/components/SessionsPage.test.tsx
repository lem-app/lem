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
import type { SessionListResponse } from '@/api/types';
import { MachineNotices, noticeText } from './MachineNotices';
import { SessionsPage } from './SessionsPage';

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

function renderWith(signOutEverywhere: () => Promise<void>) {
  const lem = { api: { sessions: async () => LIST } as unknown as Api, signOutEverywhere } as unknown as Lem;
  return render(
    <LemContext.Provider value={lem}>
      <SessionsPage />
    </LemContext.Provider>,
  );
}

afterEach(cleanup);

describe('recent sign-ins (ADR-0007 §3.4)', () => {
  it('lists every live session by its public ID, marks this one, and offers no per-session sign-out', async () => {
    renderWith(async () => {});
    const list = await screen.findByRole('list', { name: 'Sessions' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toMatch(/Unknown browser, from 203\.0\.113\.0\/24/);
    expect(items[0]?.textContent).toContain('sd_AAAAAAAAAAAAAAAAAAAA');
    expect(within(items[0] as HTMLElement).queryByText('This session')).toBeNull();
    expect(items[1]?.textContent).toMatch(/Firefox on Linux, from an unknown network/);
    expect(within(items[1] as HTMLElement).getByText('This session')).toBeTruthy();
    expect(within(list).queryAllByRole('button')).toHaveLength(0);
    expect(screen.getByText('Signed in with GitHub.')).toBeTruthy();
  });

  it('signs out everywhere only after it is confirmed, and says why it failed', async () => {
    const calls: string[] = [];
    renderWith(async () => {
      calls.push('everywhere');
      throw new Error('Sign out everywhere failed: 500');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
    expect(calls).toEqual([]);
    const dialog = screen.getByRole('alertdialog', { name: 'Sign out everywhere' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Sign out of every session' }));
    await waitFor(() => expect(calls).toEqual(['everywhere']));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('failed: 500'));
  });

  it('logoutAll posts an empty body to /auth/logout-all and expects 204', async () => {
    const seen: { url: string; init?: RequestInit }[] = [];
    const api = new HttpApi(async (url, init) => {
      seen.push({ url, init });
      return new Response(null, { status: 204 });
    });
    await api.logoutAll();
    expect(seen[0]?.url).toBe('/auth/logout-all');
    expect(seen[0]?.init?.method).toBe('POST');
    expect(seen[0]?.init?.body).toBeUndefined();
  });
});

describe('the machine banner (ADR-0007 §3.4, B-01)', () => {
  it('names each machine added or re-keyed, when, and from which network', () => {
    const at = Date.UTC(2026, 10, 28, 12, 0);
    render(
      <MachineNotices
        notices={[
          { kind: 'rekeyed', machine_id: 'm_1', alias: 'build box', at, network: '198.51.100.0/24' },
          { kind: 'added', machine_id: 'm_2', alias: 'laptop', at },
        ]}
      />,
    );
    const items = within(screen.getByRole('list', { name: 'Machines added or re-keyed' })).getAllByRole(
      'listitem',
    );
    expect(items.map((i) => i.textContent)).toEqual([
      noticeText({ kind: 'rekeyed', machine_id: 'm_1', alias: 'build box', at, network: '198.51.100.0/24' }),
      noticeText({ kind: 'added', machine_id: 'm_2', alias: 'laptop', at }),
    ]);
    expect(items[0]?.textContent).toMatch(/^Machine build box re-keyed .* from 198\.51\.100\.0\/24\.$/);
    expect(items[1]?.textContent).toMatch(/^Machine laptop approved .*\.$/);
    expect(items[1]?.textContent).not.toContain(' from ');
  });

  it('is absent when there is nothing to show', () => {
    render(<MachineNotices notices={[]} />);
    expect(screen.queryByTestId('machine-notices')).toBeNull();
  });
});
