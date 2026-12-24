// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LemContext, type Lem } from '@/app-context';
import { HttpApi, ProblemError, type Api } from '@/api/client';
import type { MachineNotice, RelayUsageResponse, SessionListResponse } from '@/api/types';
import { NO_NOTIFICATIONS, ONLY_TRUSTED } from '@/components/BrowserNotifications';
import { DialogsProvider } from '@/components/dialogs/DialogHost';
import { noticeText } from '@/components/MachineNotices';
import { InventoryContext, InventoryStore } from '@/lib/inventory';
import { leavePage } from '@/lib/sharing';
import { newRendererOn, RENDERER_KEY } from '@/runtime/renderer-pref';
import { notifierFor } from '@/runtime/notify';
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
  endsAt = null,
  untrustBrowser = async () => {},
  sessionChanged = async () => {},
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
  endsAt?: number | null;
  untrustBrowser?: () => Promise<void>;
  sessionChanged?: () => Promise<void>;
} = {}) {
  const lem = {
    api: { sessions, relayUsage, disconnectIdentity, untrustBrowser } as unknown as Api,
    cfg: {
      staging,
      providers: [
        { slug: 'google', name: 'Google' },
        { slug: 'github', name: 'GitHub' },
      ],
    },
    session: {
      session_id: 'sd_1',
      user: {
        id: 'u_1',
        issuer: 'https://id.example',
        name: 'Ada Lovelace',
        ...(email !== null ? { email } : {}),
      },
      tenant: { id: 't_1', name: 'Ada' },
      step_up_fresh: fresh,
      ...(agentView ? { agent_view: true } : {}),
      ...(endsAt === null ? {} : { short_session: { ends_at: endsAt } }),
    },
    signOut,
    signOutEverywhere,
    sessionChanged,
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

describe('Settings: whether this browser is trusted', () => {
  const TONIGHT = new Date(2026, 11, 22, 21, 40).getTime();
  const at = new Date(TONIGHT).toLocaleTimeString(undefined, { timeStyle: 'short' });

  it('trusted: says so, and Stop trusting works at once', async () => {
    const calls: string[] = [];
    renderWith({
      untrustBrowser: async () => void calls.push('untrust'),
      sessionChanged: async () => void calls.push('read again'),
    });
    expect(screen.getByText('You trust this browser.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Stop trusting' }));
    await waitFor(() => expect(calls).toEqual(['untrust', 'read again']));
    expect(screen.queryByRole('link', { name: 'Trust this browser' })).toBeNull();
  });

  it('not trusted: says until when, and trusting goes through the provider', () => {
    const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    renderWith({ endsAt: TONIGHT });
    expect(
      screen.getByText(`You're signed in here until ${at}, or until you close this browser.`),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Stop trusting' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Trust this browser' }));
    expect(to.mock.calls).toEqual([
      [expect.stringMatching(/^\/auth\/step-up\?return_to=%2Fsettings%3Ftrust%3D[0-9a-f-]{36}$/)],
    ]);
    to.mockRestore();
    sessionStorage.clear();
  });

  it('not trusted: where the press cannot be kept it goes nowhere, and says so', () => {
    const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    vi.stubGlobal('sessionStorage', undefined);
    renderWith({ endsAt: TONIGHT });
    fireEvent.click(screen.getByRole('button', { name: 'Trust this browser' }));
    expect(screen.getByRole('alert').textContent).toBe("This browser couldn't be trusted. Try again.");
    expect(to).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    to.mockRestore();
  });

  it('not trusted: no notifications are offered', () => {
    vi.stubGlobal('Notification', { permission: 'default', requestPermission: vi.fn() });
    try {
      renderWith({ endsAt: TONIGHT, agentView: true });
      const section = screen
        .getByRole('heading', { name: 'Notifications' })
        .closest('section') as HTMLElement;
      expect(within(section).getByText(ONLY_TRUSTED)).toBeTruthy();
      expect(within(section).queryByRole('switch')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('the sign-ins of trusted browsers are marked', async () => {
    const [first, second] = LIST.sessions;
    if (first === undefined || second === undefined) throw new Error('two sessions');
    renderWith({ sessions: async () => ({ ...LIST, sessions: [{ ...first, short: true }, second] }) });
    const rows = within(await screen.findByRole('list', { name: 'Sessions' })).getAllByRole('listitem');
    expect(rows.map((r) => within(r).queryByText('Trusted') !== null)).toEqual([false, true]);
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
