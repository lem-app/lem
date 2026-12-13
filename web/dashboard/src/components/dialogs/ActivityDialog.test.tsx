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

// The Activity dialog and its way in: the account menu's first item and
// the avatar's dot, Needs you and Recent, Got it as the banner's Dismiss
// (opening acknowledges nothing), and Browser notifications in each state.

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '@/api/client';
import type { MachineNotice, SessionInfo, SessionListResponse } from '@/api/types';
import { MachineNotices, noticeText } from '@/components/MachineNotices';
import { AccountMenu } from '@/components/shell/AccountMenu';
import { NoticesStore } from '@/lib/notices';
import { SharingStore } from '@/lib/share-store';
import { activityFor } from '@/runtime/activity';
import { notifyKey } from '@/runtime/notify';
import { fakeApi } from '@/test-notify';
import { shareN } from '@/test-sharing';
import { renderSignedIn } from '@/test-utils';
import { ActivitySources, RECENT_MAX } from './ActivityDialog';

const NOW = Date.now();

const session = (i: number, current = false): SessionInfo => ({
  session_id: `sd_${String(i).padStart(20, '0')}`,
  signed_in_at: NOW - i * 60_000,
  agent: `Browser ${i}`,
  network: `198.51.100.${i}`,
  current,
});
const change = (seq: number, over: Partial<MachineNotice> = {}): MachineNotice => ({
  seq,
  kind: 'added',
  machine_id: `m_${seq}`,
  alias: `box ${seq}`,
  at: NOW - 3_600_000 + seq,
  ...over,
});

let users = 0;

const ANSWERED_WITHOUT_DIALOG = 'an invitation answered without its own dialog';

function setup({
  notices = [],
  sessions = async () => ({ provider: 'GitHub', sessions: [session(1, true)] }),
  ackNotices = async () => {},
  sharing,
  extra = {},
}: {
  notices?: MachineNotice[];
  sessions?: () => Promise<SessionListResponse>;
  ackNotices?: (seq: number) => Promise<void>;
  sharing?: SharingStore;
  extra?: Partial<Api>;
} = {}) {
  const userId = `u_activity_${++users}`;
  const api: Partial<Api> = {
    machines: async () => ({ machines: [] }),
    sessions: vi.fn(sessions),
    ackNotices: vi.fn(ackNotices),
    me: async () => null,
    ...extra,
  };
  const machineNotices = new NoticesStore(api as Api, { notices, more: false });
  const r = renderSignedIn(
    <>
      <ActivitySources />
      <AccountMenu />
      <MachineNotices />
    </>,
    {
      api,
      sharing,
      lem: {
        machineNotices,
        session: { user: { id: userId, issuer: 'https://id.example', name: 'Ada' }, notices: [] },
      } as never,
    },
  );
  return { ...r, api, userId };
}

const trigger = () => screen.getByRole('button', { name: /^Account menu/ });
const openActivity = () => {
  fireEvent.click(trigger());
  fireEvent.click(
    within(screen.getByRole('menu', { name: 'Account' })).getByRole('menuitem', { name: /^Activity/ }),
  );
  return screen.getByRole('dialog', { name: 'Activity' });
};
const sections = (d: HTMLElement) =>
  within(d)
    .queryAllByRole('region')
    .map((r) => r.querySelector('p')?.textContent);
const section = (d: HTMLElement, name: string) => within(d).getByRole('list', { name });

beforeEach(() => {
  localStorage.clear();
  history.replaceState(null, '', '/');
  Object.assign(window, { Notification: fakeApi('default', []) });
});
afterEach(() => {
  cleanup();
  fireEvent.pointerUp(window);
});

describe('the way in', () => {
  it('Activity is the account menu’s first item; with nothing pending, no dot anywhere', () => {
    setup();
    expect(trigger().getAttribute('aria-label')).toBe('Account menu, Ada');
    expect(screen.queryByTestId('account-dot')).toBeNull();
    fireEvent.click(trigger());
    const items = within(screen.getByRole('menu')).getAllByRole('menuitem');
    expect(items[0]?.textContent).toBe('Activity');
    expect(screen.queryByTestId('menu-badge')).toBeNull();
  });

  it('the dot means Needs you or something new: on the avatar, by Activity, and in the name; it goes when dealt with', async () => {
    const { api } = setup({ notices: [change(7)] });
    expect(trigger().getAttribute('aria-label')).toBe('Account menu, Ada, 1 new');
    expect(screen.getByTestId('account-dot')).toBeTruthy();
    fireEvent.click(trigger());
    expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Activity, 1 new' })).toBeTruthy();
    expect(screen.getByTestId('menu-badge')).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    // Dismissed on the banner: gone here too.
    fireEvent.click(within(screen.getByTestId('machine-notices')).getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(trigger().getAttribute('aria-label')).toBe('Account menu, Ada'));
    expect(api.ackNotices).toHaveBeenCalledWith(7);
    expect(screen.queryByTestId('account-dot')).toBeNull();
  });

  it('a notification’s click opens the dialog', () => {
    const { userId } = setup();
    act(() => activityFor(userId).requestOpen());
    expect(screen.getByRole('dialog', { name: 'Activity' })).toBeTruthy();
  });
});

describe('the Activity dialog', () => {
  it('with nothing at all: one line, and the footer', async () => {
    setup({ sessions: async () => ({ provider: 'GitHub', sessions: [] }) });
    const d = openActivity();
    expect(await within(d).findByText('Nothing new.')).toBeTruthy();
    expect(sections(d)).toEqual([]);
    expect(within(d).getByRole('link', { name: 'All security activity' }).getAttribute('href')).toBe(
      '/settings',
    );
  });

  it('Recent: newest first, capped, sign-ins as one sentence with This session, acknowledged changes; new ones marked', async () => {
    const sessions = [session(3), session(1, true), session(2)];
    const changes = Array.from({ length: 30 }, (_, i) => change(100 + i));
    setup({ sessions: async () => ({ provider: 'GitHub', sessions, machine_changes: changes }) });
    const d = openActivity();
    const recent = await within(d).findByRole('list', { name: 'Recent' });
    const rows = within(recent).getAllByRole('listitem');
    expect(rows).toHaveLength(RECENT_MAX);
    expect(rows[0]?.textContent).toContain('Signed in on Browser 1 · 198.51.100.1');
    expect(within(rows[0] as HTMLElement).getByText('This session')).toBeTruthy();
    expect(rows[1]?.textContent).toContain('Signed in on Browser 2');
    expect(rows[3]?.textContent).toContain(noticeText(changes[29] as MachineNotice));
    expect(sections(d)).toEqual(['Recent']);
    // All of it before this page loaded: none new.
    expect(recent.querySelectorAll('[data-fresh="true"]')).toHaveLength(0);
  });

  it('Needs you comes first; a terminal row goes to its tab; opening sees what is recent', async () => {
    const { userId, workspace } = setup();
    const a = activityFor(userId);
    act(() => {
      a.terminal({ tabId: 'tab-9', label: 'build', machine: 'alpha' }, 'blocked');
      a.terminal({ tabId: 'tab-8', label: 'tests', machine: 'alpha' }, 'done');
    });
    expect(trigger().getAttribute('aria-label')).toBe('Account menu, Ada, 2 new');
    const d = openActivity();
    await within(d).findByRole('list', { name: 'Recent' });
    expect(sections(d)).toEqual(['Needs you', 'Recent']);
    // The done terminal keeps its dot while the dialog is open, but is seen.
    expect(section(d, 'Recent').querySelectorAll('[data-fresh="true"]')).toHaveLength(1);
    expect(trigger().getAttribute('aria-label')).toBe('Account menu, Ada, 1 new');
    const term = within(section(d, 'Needs you')).getByRole('button', { name: /build on alpha/ });
    expect(term.textContent).toContain('Needs you');
    fireEvent.click(term);
    expect(workspace.show).toHaveBeenCalledWith('tab-9');
    expect(workspace.dropKeys).toHaveBeenCalled();
    expect(location.pathname).toBe('/workspace');
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => a.attended('tab-9'));
    expect(trigger().getAttribute('aria-label')).toBe('Account menu, Ada');
  });

  it('opening it acknowledges no machine notice; Got it does, through the same endpoint, here and on the banner', async () => {
    const { api } = setup({
      notices: [change(9), change(8)],
      sessions: async () => ({ provider: 'GitHub', sessions: [], machine_changes: [change(9), change(8)] }),
    });
    const d = openActivity();
    const needs = section(d, 'Needs you');
    const rows = within(needs).getAllByRole('listitem');
    expect(rows.map((li) => li.textContent)).toEqual([
      expect.stringContaining(noticeText(change(9))),
      expect.stringContaining(noticeText(change(8))),
    ]);
    expect(
      within(rows[0] as HTMLElement)
        .getByRole('link', { name: 'Not you?' })
        .getAttribute('href'),
    ).toBe('/settings');
    await within(d).findByRole('list', { name: 'Needs you' });
    expect(api.ackNotices).not.toHaveBeenCalled();
    // Got it on the older: that one (the cursor's), the newer still waits.
    fireEvent.click(within(rows[1] as HTMLElement).getByRole('button', { name: 'Got it' }));
    await waitFor(() => expect(api.ackNotices).toHaveBeenCalledWith(8));
    await waitFor(() => expect(within(section(d, 'Needs you')).getAllByRole('listitem')).toHaveLength(1));
    // Got it on the newer: none waits; the banner is gone too.
    fireEvent.click(within(section(d, 'Needs you')).getByRole('button', { name: 'Got it' }));
    await waitFor(() => expect(api.ackNotices).toHaveBeenCalledWith(9));
    await waitFor(() => expect(within(d).queryByRole('list', { name: 'Needs you' })).toBeNull());
    expect(screen.queryByTestId('machine-notices')).toBeNull();
    // Acknowledged: in Recent now.
    expect(within(section(d, 'Recent')).getAllByRole('listitem')).toHaveLength(2);
  });

  it('an invitation is never answered here: every control of it opens the invitation itself', async () => {
    const invite = shareN(1, { state: 'invited', owner_name: 'Bob', created_at: NOW - 60_000 });
    const accept = vi.fn(async () => ({ ...invite, state: 'active' as const }));
    const decline = vi.fn(async () => {});
    const api = {
      shares: async () => ({ shares: [] }),
      shared: async () => ({ shares: [invite], invitations_total: 1 }),
    } as unknown as Api;
    const sharing = new SharingStore(api, { on: true, storage: localStorage, key: 'seen' });
    await sharing.refresh('owned');
    await sharing.refresh('shared');
    const row = () => {
      setup({ sharing, extra: { acceptInvitation: accept, declineInvitation: decline } });
      const d = openActivity();
      return { d, row: within(section(d, 'Needs you')).getByRole('listitem') };
    };
    const first = row();
    expect(first.row.textContent).toContain('Bob invited you to build');
    // No control in the dialog says it answers an invitation.
    const named = within(first.d)
      .queryAllByRole('button')
      .map((b) => b.textContent ?? '');
    expect(
      named.filter((t) => /accept|decline|join/i.test(t)),
      ANSWERED_WITHOUT_DIALOG,
    ).toEqual([]);
    const count = within(first.row).getAllByRole('button').length;
    expect(within(first.row).getByRole('button', { name: 'Review' })).toBeTruthy();
    // Each of the row's controls, pressed on its own: none answers it, and
    // each opens the invitation's own dialog (who invites; Accept, Decline
    // and Report there).
    for (let i = 0; i < count; i++) {
      cleanup();
      const { row: r } = row();
      fireEvent.click(within(r).getAllByRole('button')[i] as HTMLElement);
      await act(async () => {
        await Promise.resolve();
      });
      expect(accept, ANSWERED_WITHOUT_DIALOG).not.toHaveBeenCalled();
      expect(decline, ANSWERED_WITHOUT_DIALOG).not.toHaveBeenCalled();
      const invitation = await screen.findByRole('dialog', {
        name: /Bob wants to share a terminal with you/,
      });
      expect(within(invitation).getByRole('button', { name: 'Accept' })).toBeTruthy();
      expect(screen.queryByRole('dialog', { name: 'Activity' })).toBeNull();
    }
  });
});

describe('Browser notifications', () => {
  it('asks the browser only when switched on, never on render or open; on, it is checked and kept', async () => {
    const api = fakeApi('default', []);
    Object.assign(window, { Notification: api });
    const { userId } = setup();
    const sw = within(openActivity()).getByRole('switch', { name: 'Browser notifications' });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(api.requestPermission).not.toHaveBeenCalled();
    api.requestPermission = vi.fn(() => {
      Object.assign(api, { permission: 'granted' });
      return Promise.resolve('granted' as const);
    });
    await act(async () => {
      fireEvent.click(sw);
      await Promise.resolve();
    });
    expect(api.requestPermission).toHaveBeenCalledTimes(1);
    expect(sw.getAttribute('aria-checked')).toBe('true');
    expect(localStorage.getItem(notifyKey(userId))).toBe('on');
    fireEvent.click(sw);
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(localStorage.getItem(notifyKey(userId))).toBe(null);
  });

  it('blocked by the browser: off, not switchable, and says why', () => {
    const api = fakeApi('denied', []);
    Object.assign(window, { Notification: api });
    setup();
    const sw = within(openActivity()).getByRole('switch', { name: 'Browser notifications' });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect((sw as HTMLButtonElement).disabled).toBe(true);
    expect(sw.getAttribute('title')).toBe('Notifications are blocked in this browser');
    fireEvent.click(sw);
    expect(api.requestPermission).not.toHaveBeenCalled();
  });

  it('not there where the browser has no notifications', () => {
    Reflect.deleteProperty(window, 'Notification');
    setup();
    expect(within(openActivity()).queryByRole('switch')).toBeNull();
  });
});
