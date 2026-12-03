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

import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MachineNotice, SessionInfo, SessionListResponse } from '@/api/types';
import { noticeText } from '@/components/MachineNotices';
import { renderSignedIn } from '@/test-utils';
import { ACTIVITY_ROWS } from './ActivityDialog';
import { useDialogs } from './controller';

const NOW = Date.now();

const session = (i: number, current = false): SessionInfo => ({
  session_id: `sd_${String(i).padStart(20, '0')}`,
  signed_in_at: NOW - i * 60_000,
  agent: `Browser ${i}`,
  current,
});
const change = (seq: number): MachineNotice => ({
  seq,
  kind: 'added',
  machine_id: `m_${seq}`,
  alias: `box ${seq}`,
  at: NOW - seq,
});

function OpenActivity() {
  const { open } = useDialogs();
  useEffect(() => open({ kind: 'activity' }), [open]);
  return null;
}

function setup(sessions: () => Promise<SessionListResponse>) {
  return renderSignedIn(<OpenActivity />, { api: { machines: async () => ({ machines: [] }), sessions } });
}

beforeEach(() => history.replaceState(null, '', '/'));
afterEach(cleanup);

describe('Security activity', () => {
  it('shows it is loading, then the newest machine changes and sign-ins, with the advice', async () => {
    let answer: (v: SessionListResponse) => void = () => {};
    setup(() => new Promise((r) => (answer = r)));
    const dialog = await screen.findByRole('dialog', { name: 'Security activity' });
    expect(within(dialog).getByRole('status', { name: 'Loading security activity' })).toBeTruthy();
    // Out of order on purpose: the newest sign-ins come first.
    const sessions = [
      session(7),
      session(1, true),
      session(3),
      session(2),
      session(6),
      session(4),
      session(5),
    ];
    const changes = [1, 2, 3, 4, 5, 6, 7].map((n) => change(100 - n));
    answer({ provider: 'GitHub', sessions, machine_changes: changes });
    const machines = await within(dialog).findByRole('list', { name: 'Recent machine changes' });
    expect(
      within(machines)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(changes.slice(0, ACTIVITY_ROWS).map((n) => noticeText(n)));
    const signIns = within(dialog).getByRole('list', { name: 'Recent sign-ins' });
    const rows = within(signIns).getAllByRole('listitem');
    expect(rows).toHaveLength(ACTIVITY_ROWS);
    expect(rows.map((li) => /Browser (\d)/.exec(li.textContent ?? '')?.[1])).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
    ]);
    expect(within(rows[0] as HTMLElement).getByText('This session')).toBeTruthy();
    expect(within(dialog).getByText(/^Not you\? Remove the machine, sign out everywhere/)).toBeTruthy();
    expect(within(dialog).queryByRole('status')).toBeNull();
  });

  it('says when nothing changed', async () => {
    setup(async () => ({ provider: 'GitHub', sessions: [session(1, true)] }));
    const dialog = await screen.findByRole('dialog', { name: 'Security activity' });
    expect(await within(dialog).findByText('None in the last 90 days.')).toBeTruthy();
    expect(within(dialog).queryByRole('list', { name: 'Recent machine changes' })).toBeNull();
  });

  it('says why it could not be read', async () => {
    setup(async () => {
      throw new Error('Sessions failed: 503');
    });
    const dialog = await screen.findByRole('dialog', { name: 'Security activity' });
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe('Sessions failed: 503'));
    expect(within(dialog).queryByRole('list')).toBeNull();
  });

  it('Open Settings & security goes there and closes; Done closes', async () => {
    setup(async () => ({ provider: 'GitHub', sessions: [] }));
    let dialog = await screen.findByRole('dialog', { name: 'Security activity' });
    const link = within(dialog).getByRole('link', { name: 'Open Settings & security' });
    expect(link.getAttribute('href')).toBe('/settings');
    fireEvent.click(link);
    expect(location.pathname).toBe('/settings');
    expect(screen.queryByRole('dialog')).toBeNull();
    cleanup();
    history.replaceState(null, '', '/');
    setup(async () => ({ provider: 'GitHub', sessions: [] }));
    dialog = await screen.findByRole('dialog', { name: 'Security activity' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(location.pathname).toBe('/');
  });
});
