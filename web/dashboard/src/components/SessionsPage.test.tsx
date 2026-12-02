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
import type { MachineNotice, SessionListResponse } from '@/api/types';
import { MachineNotices, noticeSummary, noticeText } from './MachineNotices';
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

describe('the machine banner (ADR-0007 §3.4, B-01, B-02)', () => {
  const at = Date.UTC(2026, 10, 28, 12, 0);
  const REKEYED: MachineNotice = {
    kind: 'rekeyed',
    machine_id: 'm_1',
    alias: 'build box',
    at,
    network: '198.51.100.0/24',
  };
  const ADDED: MachineNotice = { kind: 'added', machine_id: 'm_2', alias: 'laptop', at: at - 60_000 };

  function banner(notices: MachineNotice[], ackNotices: (through: number) => Promise<void> = async () => {}) {
    const lem = { api: { ackNotices } as unknown as Api } as unknown as Lem;
    return render(
      <LemContext.Provider value={lem}>
        <MachineNotices notices={notices} />
      </LemContext.Provider>,
    );
  }

  it('says, in one line, which machine was added or re-keyed, when, and from which network', () => {
    expect(noticeText(REKEYED)).toMatch(/^Machine build box re-keyed .* from 198\.51\.100\.0\/24\.$/);
    expect(noticeText(ADDED)).toMatch(/^Machine laptop approved .*\.$/);
    expect(noticeText(ADDED)).not.toContain(' from ');
    banner([REKEYED]);
    expect(screen.getByTestId('machine-notices').textContent).toContain(noticeText(REKEYED));
    cleanup();
    banner([REKEYED, ADDED]);
    const b = screen.getByTestId('machine-notices');
    expect(b.textContent).toContain('2 machine changes: build box re-keyed, laptop approved.');
    expect(within(b).queryByRole('list')).toBeNull();
    expect(noticeSummary([REKEYED, ADDED, REKEYED, ADDED, ADDED])).toBe(
      '5 machine changes: build box re-keyed, laptop approved, build box re-keyed, and 2 more.',
    );
  });

  it('dismisses on the CP through the newest notice shown, then hides', async () => {
    const acked: number[] = [];
    banner([ADDED, REKEYED], async (through) => {
      acked.push(through);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByTestId('machine-notices')).toBeNull());
    expect(acked).toEqual([REKEYED.at]);
  });

  it('stays when the CP did not record the dismissal', async () => {
    banner([REKEYED], async () => {
      throw new Error('500');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() =>
      expect(screen.getByTestId('machine-notices').textContent).toContain('Could not dismiss'),
    );
  });

  it('Review opens the sign-ins page', () => {
    history.replaceState(null, '', '/');
    banner([REKEYED]);
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    expect(location.pathname).toBe('/sessions');
  });

  it('is absent when there is nothing to show', () => {
    banner([]);
    expect(screen.queryByTestId('machine-notices')).toBeNull();
  });

  it('the sign-ins page lists every machine change, dismissed or not', async () => {
    const lem = {
      api: { sessions: async () => ({ ...LIST, machine_changes: [REKEYED, ADDED] }) } as unknown as Api,
    } as unknown as Lem;
    render(
      <LemContext.Provider value={lem}>
        <SessionsPage />
      </LemContext.Provider>,
    );
    const items = within(await screen.findByRole('list', { name: 'Machine changes' })).getAllByRole(
      'listitem',
    );
    expect(items.map((i) => i.textContent)).toEqual([noticeText(REKEYED), noticeText(ADDED)]);
  });

  it('ackNotices posts notice.ack.request to /v1/notices/ack and expects 204', async () => {
    const seen: { url: string; init?: RequestInit }[] = [];
    const api = new HttpApi(async (url, init) => {
      seen.push({ url, init });
      return new Response(null, { status: 204 });
    });
    await api.ackNotices(at);
    expect(seen[0]?.url).toBe('/v1/notices/ack');
    expect(seen[0]?.init?.method).toBe('POST');
    expect(seen[0]?.init?.body).toBe(JSON.stringify({ through: at }));
  });
});
