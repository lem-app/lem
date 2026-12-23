// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LemContext, type Lem } from '@/app-context';
import { HttpApi, ProblemError, type Api } from '@/api/client';
import type { MachineNotice, RelayUsageResponse, SessionListResponse } from '@/api/types';
import { NO_NOTIFICATIONS } from '@/components/BrowserNotifications';
import { DialogsProvider } from '@/components/dialogs/DialogHost';
import { noticeText } from '@/components/MachineNotices';
import { InventoryContext, InventoryStore } from '@/lib/inventory';
import { leavePage } from '@/lib/sharing';
import { newRendererOn, RENDERER_KEY } from '@/runtime/renderer-pref';
import { notifierFor } from '@/runtime/notify';
import { panesMode, resetPanesMode } from '@/runtime/panes-mode';
import { fakeLock, type FakeLock } from '@/test-lock';
import { fakeApi } from '@/test-notify';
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
  staging = false,
  disconnectIdentity = async () => {},
  fresh = true,
  agentView = false,
  lock = fakeLock(),
}: {
  sessions?: () => Promise<SessionListResponse>;
  relayUsage?: () => Promise<RelayUsageResponse | null>;
  signOut?: () => void;
  signOutEverywhere?: () => Promise<void>;
  email?: string | null;
  staging?: boolean;
  disconnectIdentity?: (provider: string) => Promise<void>;
  fresh?: boolean;
  agentView?: boolean;
  lock?: FakeLock;
} = {}) {
  const lem = {
    api: { sessions, relayUsage, disconnectIdentity } as unknown as Api,
    cfg: {
      staging,
      providers: [
        { slug: 'google', name: 'Google' },
        { slug: 'github', name: 'GitHub' },
      ],
    },
    session: {
      user: {
        id: 'u_1',
        issuer: 'https://id.example',
        name: 'Ada Lovelace',
        ...(email !== null ? { email } : {}),
      },
      tenant: { id: 't_1', name: 'Ada' },
      step_up_fresh: fresh,
      ...(agentView ? { agent_view: true } : {}),
    },
    signOut,
    signOutEverywhere,
    lock,
  } as unknown as Lem;
  return render(
    <LemContext.Provider value={lem}>
      <InventoryContext.Provider value={new InventoryStore(lem.api)}>
        <DialogsProvider>
          <SettingsPage />
        </DialogsProvider>
      </InventoryContext.Provider>
    </LemContext.Provider>,
  );
}

afterEach(cleanup);

describe('Settings & security', () => {
  it('Lock: comes first where it is offered, and is not there where it is not', async () => {
    const headings = () => screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
    renderWith({ lock: fakeLock({ offered: true }) });
    await screen.findByRole('list', { name: 'Sign-in providers' });
    expect(headings().slice(0, 2)).toEqual(['Lock', 'Account']);
    cleanup();
    renderWith({ lock: fakeLock({ offered: false }) });
    await screen.findByRole('list', { name: 'Sign-in providers' });
    expect(headings()[0]).toBe('Account');
  });

  it('Sign-in providers: connects one not yet connected; the last one connected has no Disconnect', async () => {
    renderWith({ sessions: async () => ({ ...LIST, connected: ['google'] }) });
    const list = await screen.findByRole('list', { name: 'Sign-in providers' });
    const google = within(list).getByText('Google').closest('li') as HTMLElement;
    const github = within(list).getByText('GitHub').closest('li') as HTMLElement;
    expect(within(google).getByText('Connected')).toBeTruthy();
    expect(within(google).queryByRole('button')).toBeNull();
    expect(within(github).queryByText('Connected')).toBeNull();
    expect(within(github).getByRole('link', { name: 'Connect' }).getAttribute('href')).toBe(
      '/auth/link?issuer=github&return_to=%2Fsettings',
    );
  });

  it('Sign-in providers: without a recent sign-in, Connect signs in again first and comes back here', async () => {
    renderWith({ sessions: async () => ({ ...LIST, connected: ['google'] }), fresh: false });
    const list = await screen.findByRole('list', { name: 'Sign-in providers' });
    const github = within(list).getByText('GitHub').closest('li') as HTMLElement;
    expect(within(github).getByRole('link', { name: 'Connect' }).getAttribute('href')).toBe(
      '/auth/step-up?return_to=%2Fsettings',
    );
  });

  it('Sign-in providers: a disconnect that needs a recent sign-in goes to sign in again', async () => {
    const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    renderWith({
      sessions: async () => ({ ...LIST, connected: ['google', 'github'] }),
      disconnectIdentity: async () => {
        throw new ProblemError({
          type: 'about:blank',
          title: 'Recent sign-in required',
          status: 401,
          code: 'reauth_required',
        });
      },
    });
    const list = await screen.findByRole('list', { name: 'Sign-in providers' });
    const github = within(list).getByText('GitHub').closest('li') as HTMLElement;
    fireEvent.click(within(github).getByRole('button', { name: 'Disconnect' }));
    fireEvent.click(
      within(screen.getByRole('alertdialog', { name: 'Disconnect GitHub' })).getByRole('button', {
        name: 'Disconnect GitHub',
      }),
    );
    await waitFor(() => expect(to).toHaveBeenCalledWith('/auth/step-up?return_to=%2Fsettings'));
    to.mockRestore();
  });

  it('Sign-in providers: disconnects only once confirmed, then reads the list again', async () => {
    const calls: string[] = [];
    let connected = ['google', 'github'];
    renderWith({
      sessions: async () => ({ ...LIST, connected }),
      disconnectIdentity: async (p) => {
        calls.push(p);
        connected = ['google'];
      },
    });
    const list = await screen.findByRole('list', { name: 'Sign-in providers' });
    const github = within(list).getByText('GitHub').closest('li') as HTMLElement;
    fireEvent.click(within(github).getByRole('button', { name: 'Disconnect' }));
    expect(calls).toEqual([]);
    const ask = screen.getByRole('alertdialog', { name: 'Disconnect GitHub' });
    fireEvent.click(within(ask).getByRole('button', { name: 'Disconnect GitHub' }));
    await waitFor(() => expect(calls).toEqual(['github']));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Disconnect' })).toBeNull());
  });

  it('Notifications: the browser is asked only as the switch is pressed, never as the page opens', async () => {
    const api = fakeApi('default', []);
    Object.assign(notifierFor('u_1'), { api });
    renderWith({ agentView: true });
    const section = screen.getByRole('region', { name: 'Notifications' });
    const sw = within(section).getByRole('switch', { name: 'Browser notifications' });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(api.requestPermission).not.toHaveBeenCalled();
    api.requestPermission = vi.fn(() => {
      Object.assign(api, { permission: 'granted' });
      return Promise.resolve('granted' as const);
    });
    fireEvent.click(sw);
    await waitFor(() => expect(sw.getAttribute('aria-checked')).toBe('true'));
    expect(api.requestPermission).toHaveBeenCalledTimes(1);
    notifierFor('u_1').turnOff();
  });

  it('Notifications: where the browser has none for the page, it says so and offers no switch', () => {
    Object.assign(notifierFor('u_1'), { api: null });
    renderWith({ agentView: true });
    const section = screen.getByRole('region', { name: 'Notifications' });
    expect(within(section).queryByRole('switch')).toBeNull();
    expect(within(section).getByText(NO_NOTIFICATIONS)).toBeTruthy();
  });

  it('Notifications: shown only to an account with the Agent view, the one source of notifications', () => {
    Object.assign(notifierFor('u_1'), { api: fakeApi('default', []) });
    renderWith();
    expect(screen.queryByRole('region', { name: 'Notifications' })).toBeNull();
    expect(screen.queryByRole('switch', { name: 'Browser notifications' })).toBeNull();
    cleanup();
    renderWith({ agentView: true });
    const section = screen.getByRole('region', { name: 'Notifications' });
    expect(within(section).getByRole('switch', { name: 'Browser notifications' })).toBeTruthy();
  });

  it('herdr sessions: every pane until the focused one is chosen, kept in this browser alone', () => {
    localStorage.clear();
    resetPanesMode();
    const asked = vi.spyOn(globalThis, 'fetch');
    renderWith({ agentView: true });
    const choice = screen.getByRole<HTMLSelectElement>('combobox', { name: 'herdr sessions' });
    expect([...choice.options].map((o) => o.text)).toEqual(['Every pane', 'Focused pane']);
    expect(choice.value).toBe('every');
    asked.mockClear();
    fireEvent.change(choice, { target: { value: 'focused' } });
    expect([choice.value, panesMode()]).toEqual(['focused', 'focused']);
    expect(asked).not.toHaveBeenCalled();
    asked.mockRestore();
    localStorage.clear();
    resetPanesMode();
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

  it('under Lock an unlocked browser signs out the others and stays; any other signs out everywhere', () => {
    const lock = fakeLock({ state: 'locked' });
    renderWith({ lock });
    expect(screen.getByRole('button', { name: 'Sign out everywhere' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Sign out other browsers' })).toBeNull();
    act(() => lock.show({ state: 'open' }));
    expect(screen.getByRole('button', { name: 'Sign out other browsers' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Sign out everywhere' })).toBeNull();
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
});

describe('the new terminal renderer', () => {
  it('is off unless chosen, a switch of this device kept in its storage, and off again when turned off', async () => {
    localStorage.clear();
    renderWith({ staging: true });
    const sw = screen.getByRole('switch', { name: 'New terminal renderer' });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(newRendererOn(true)).toBe(false);
    fireEvent.click(sw);
    expect(sw.getAttribute('aria-checked')).toBe('true');
    expect(localStorage.getItem(RENDERER_KEY)).toBe('rows');
    expect(newRendererOn(true)).toBe(true);
    fireEvent.click(sw);
    expect(newRendererOn(true)).toBe(false);
    expect(localStorage.getItem(RENDERER_KEY)).toBeNull();
    // Anything but the one word stored is off.
    localStorage.setItem(RENDERER_KEY, 'true');
    expect(newRendererOn(true)).toBe(false);
    localStorage.clear();
  });

  it('is not offered outside staging, and is off there whatever this browser has stored', () => {
    localStorage.setItem(RENDERER_KEY, 'rows');
    renderWith();
    expect(screen.queryByRole('switch', { name: 'New terminal renderer' })).toBeNull();
    expect(newRendererOn(false)).toBe(false);
    localStorage.clear();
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
