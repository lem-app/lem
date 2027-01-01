// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LemContext, type Lem } from '@/app-context';
import { HttpApi, ProblemError, type Api } from '@/api/client';
import type { MachineNotice, RelayUsageResponse, SessionListResponse, ShareItem } from '@/api/types';
import { NO_NOTIFICATIONS, ONLY_TRUSTED } from '@/components/BrowserNotifications';
import { DialogsProvider } from '@/components/dialogs/DialogHost';
import { noticeText } from '@/components/MachineNotices';
import { InventoryContext, InventoryStore } from '@/lib/inventory';
import { navigate, useRoute } from '@/lib/router';
import { settingsPath, type SettingsPageId } from '@/lib/settings-pages';
import { SharingContext, SharingStore } from '@/lib/share-store';
import { leavePage } from '@/lib/sharing';
import type { LockView } from '@/lock/keeper';
import { newRendererOn, RENDERER_KEY } from '@/runtime/renderer-pref';
import { notifierFor } from '@/runtime/notify';
import { delegatedLine, markDelegated } from '@/lib/own-tab';
import { panesMode, resetPanesMode } from '@/runtime/panes-mode';
import { fakeLock, type FakeLock } from '@/test-lock';
import { fakeApi } from '@/test-notify';
import { at as standing, known, split } from '@/test-lock-screens';
import { shareN } from '@/test-sharing';
import { SettingsPage, WIDE_PX } from './SettingsPage';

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

function Routed() {
  const route = useRoute();
  return route.name === 'settings' ? <SettingsPage page={route.page} /> : null;
}

/** jsdom lays nothing out: the room the page has. */
function room(px: number, scrollbar = 0) {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(px - scrollbar);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(px);
}

function renderWith({
  page,
  address = settingsPath(page),
  shares,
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
  stopTrusting = () => {},
}: {
  page?: SettingsPageId;
  address?: string;
  // Sharing is on with these.
  shares?: ShareItem[];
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
  stopTrusting?: () => void;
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
    stopTrusting,
    lock,
  } as unknown as Lem;
  const sharing =
    shares === undefined
      ? null
      : new SharingStore({ shares: async () => ({ shares }) } as unknown as Api, { on: true });
  void sharing?.refresh('owned');
  history.replaceState(null, '', address);
  return render(
    <LemContext.Provider value={lem}>
      <InventoryContext.Provider value={new InventoryStore(lem.api)}>
        <SharingContext.Provider value={sharing}>
          <DialogsProvider>
            <div data-page-scroll="">
              <Routed />
            </div>
          </DialogsProvider>
        </SharingContext.Provider>
      </InventoryContext.Provider>
    </LemContext.Provider>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  history.replaceState(null, '', '/');
});

const list = () => screen.getByRole('navigation', { name: 'Settings' });
const items = () =>
  within(list())
    .getAllByRole('link')
    .map((a) => a.textContent);
const title = () => screen.getByRole('heading', { level: 1 });
const EVERYTHING = { lock: fakeLock({ offered: true }), shares: [], agentView: true };

describe('Settings: the list and its pages', () => {
  it('where there is room, the list stays beside the page and marks the one shown', () => {
    room(WIDE_PX);
    renderWith({ ...EVERYTHING });
    expect(title().textContent).toBe('Account');
    expect(items()).toEqual(['Account', 'Security', 'Lock', 'Sharing', 'Appearance', 'Notifications']);
    expect(location.pathname).toBe('/settings');
    fireEvent.click(within(list()).getByRole('link', { name: 'Security' }));
    expect(location.pathname).toBe('/settings/security');
    expect(title().textContent).toBe('Security');
    expect(within(list()).getByRole('link', { current: 'page' }).textContent).toBe('Security');
    expect(document.activeElement).not.toBe(title());
    expect(screen.queryByRole('link', { name: 'Settings' })).toBeNull();
  });

  it('without the room, the list is the first screen; Back is one step, and the title has the focus', async () => {
    room(WIDE_PX - 1);
    renderWith({ ...EVERYTHING });
    expect(title().textContent).toBe('Settings');
    expect(document.activeElement).not.toBe(title());
    for (const back of [
      () => fireEvent.click(screen.getByRole('link', { name: 'Settings' })),
      () => history.back(),
    ]) {
      const before = history.length;
      fireEvent.click(within(list()).getByRole('link', { name: 'Appearance' }));
      expect(title().textContent).toBe('Appearance');
      expect(document.activeElement).toBe(title());
      expect(screen.queryByRole('navigation', { name: 'Settings' })).toBeNull();
      act(back);
      await waitFor(() => expect(title().textContent).toBe('Settings'));
      expect(location.pathname).toBe('/settings');
      expect(document.activeElement).toBe(title());
      expect(history.length).toBeLessThanOrEqual(before + 1);
    }
  });

  it('a page opened from elsewhere has the focus on its title, and its way back leads to the list', () => {
    renderWith({ page: 'security' });
    expect(document.activeElement).toBe(title());
    act(() => navigate('/settings/account'));
    fireEvent.click(screen.getByRole('link', { name: 'Settings' }));
    expect(location.pathname).toBe('/settings');
  });

  it('a page opened beside the list leaves the focus before it, so Tab comes to the list first', () => {
    room(WIDE_PX);
    renderWith({ page: 'security' });
    expect(title().textContent).toBe('Security');
    expect(document.activeElement).toBe(document.body);
  });

  it('another width keeps the page, and takes the focus nowhere', () => {
    let resized = () => {};
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(fn: () => void) {
          resized = fn;
        }
        observe() {}
        disconnect() {}
      },
    );
    try {
      room(WIDE_PX);
      renderWith({ page: 'security' });
      const everywhere = screen.getByRole('button', { name: 'Sign out everywhere' });
      everywhere.focus();
      room(WIDE_PX - 1);
      act(() => resized());
      expect(screen.queryByRole('navigation', { name: 'Settings' })).toBeNull();
      expect(document.activeElement).toBe(everywhere);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a page's scrollbar does not take the list from beside it", () => {
    room(WIDE_PX, 15);
    renderWith();
    expect(title().textContent).toBe('Account');
  });

  it('an item is there only when its page has something, and says what matters', async () => {
    renderWith();
    expect(items()).toEqual(['Account', 'Security', 'Appearance']);
    cleanup();
    const accepted = [1, 2].map((n) => shareN(n, { state: 'accepted' }));
    renderWith({ lock: fakeLock({ offered: true }), shares: [...accepted, shareN(3)], agentView: true });
    await waitFor(() => expect(items()[3]).toBe('Sharing2 waiting for you'));
    cleanup();
    renderWith({ shares: [shareN(3)] });
    await act(async () => {});
    expect(items()[2]).toBe('Sharing');
  });

  const locked = standing('locked');
  const offline = standing('offline');
  const both = known({ m_a: locked, m_b: locked });
  const some = known({ m_a: locked, m_b: standing('unlocked') });
  const none = known({ m_a: standing('unlocked'), m_b: standing('unlocked') });
  it.each<[string, Partial<LockView>, string]>([
    ['every machine locked', { state: 'open', kept: 'known', ...both }, 'On'],
    ['every machine locked, to be unlocked here', { state: 'locked', kept: 'known', ...both }, 'On'],
    ['one of two locked', { state: 'open', kept: 'known', ...some }, '1 of 2 machines'],
    [
      'one of two offline',
      { state: 'open', kept: 'known', ...known({ a: locked, b: offline }) },
      '1 of 2 machines',
    ],
    [
      'all offline',
      { state: 'open', kept: 'known', ...known({ a: offline, b: offline }) },
      '0 of 2 machines',
    ],
    ['no machine', { state: 'open', kept: 'known' }, ''],
    ['a lock nobody can use any more', { state: 'locked', kept: 'known', mayRetire: true, ...some }, ''],
    ['turned off', { state: 'off', kept: 'known', offered: true, ...none }, 'Off'],
    ['turned off, and one still locked', { state: 'off', kept: 'known', ...some }, ''],
    [
      'one of two on another side',
      { state: 'open', kept: 'known', ...known({ m_a: locked, m_b: split([]) }) },
      '1 of 2 machines',
    ],
    [
      'all on another side',
      { state: 'open', kept: 'known', ...known({ m_a: split([]), m_b: split([]) }) },
      '0 of 2 machines',
    ],
    ['never met, and nobody asked', { offered: true }, ''],
    ['not read yet', { state: 'open', kept: 'loading', ...both }, ''],
    ['not to be read', { state: 'open', kept: 'unreadable', ...both }, ''],
    ["another account's", { state: 'open', kept: 'known', account: true, ...both }, ''],
  ])('the list says of Lock what its page does: %s', (_, view, says) => {
    renderWith({ lock: fakeLock(view) });
    expect(items()[2]).toBe(`Lock${says}`);
  });

  it('the former address of Sharing leads to its page', () => {
    renderWith({ address: '/settings?section=sharing', shares: [] });
    expect(location.pathname + location.search).toBe('/settings/sharing');
    expect(title().textContent).toBe('Sharing');
  });

  it.each([
    '/settings/nothing',
    '/settings/',
    '/settings/lock',
    '/settings/sharing',
    '/settings/notifications',
  ])('%s, a page that is not there, leads to the list', (address) => {
    renderWith({ address });
    expect(title().textContent).toBe('Settings');
    expect(location.pathname).toBe('/settings');
  });

  it('a page says its title once: the section under it is named, not titled', () => {
    renderWith({ ...EVERYTHING, page: 'lock' });
    expect(screen.getAllByRole('heading').map((h) => h.textContent)).toEqual(['Lock']);
    expect(screen.getByRole('region', { name: 'Lock' })).toBeTruthy();
  });
});

describe('Settings', () => {
  it('Sign-in providers: connects one not yet connected; the last one connected has no Disconnect', async () => {
    renderWith({ page: 'account', sessions: async () => ({ ...LIST, connected: ['google'] }) });
    const list = await screen.findByRole('list', { name: 'Sign-in providers' });
    const google = within(list).getByText('Google').closest('li') as HTMLElement;
    const github = within(list).getByText('GitHub').closest('li') as HTMLElement;
    expect(within(google).getByText('Connected')).toBeTruthy();
    expect(within(google).queryByRole('button')).toBeNull();
    expect(within(github).queryByText('Connected')).toBeNull();
    expect(within(github).getByRole('link', { name: 'Connect' }).getAttribute('href')).toBe(
      '/auth/link?issuer=github&return_to=%2Fsettings%2Faccount',
    );
  });

  it('Sign-in providers: without a recent sign-in, Connect signs in again first and comes back here', async () => {
    renderWith({ page: 'account', sessions: async () => ({ ...LIST, connected: ['google'] }), fresh: false });
    const list = await screen.findByRole('list', { name: 'Sign-in providers' });
    const github = within(list).getByText('GitHub').closest('li') as HTMLElement;
    expect(within(github).getByRole('link', { name: 'Connect' }).getAttribute('href')).toBe(
      '/auth/step-up?return_to=%2Fsettings%2Faccount',
    );
  });

  it('Sign-in providers: a disconnect that needs a recent sign-in goes to sign in again', async () => {
    const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    renderWith({
      page: 'account',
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
    await waitFor(() => expect(to).toHaveBeenCalledWith('/auth/step-up?return_to=%2Fsettings%2Faccount'));
    to.mockRestore();
  });

  it('Sign-in providers: disconnects only once confirmed, then reads the list again', async () => {
    const calls: string[] = [];
    let connected = ['google', 'github'];
    renderWith({
      page: 'account',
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
    renderWith({ page: 'notifications', agentView: true });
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
    renderWith({ page: 'notifications', agentView: true });
    const section = screen.getByRole('region', { name: 'Notifications' });
    expect(within(section).queryByRole('switch')).toBeNull();
    expect(within(section).getByText(NO_NOTIFICATIONS)).toBeTruthy();
  });

  it('herdr sessions: every pane until the focused one is chosen, kept in this browser alone', () => {
    localStorage.clear();
    resetPanesMode();
    const asked = vi.spyOn(globalThis, 'fetch');
    renderWith({ page: 'appearance', agentView: true });
    const section = screen.getByRole('region', { name: 'Agent view' });
    const choice = within(section).getByRole<HTMLSelectElement>('combobox', { name: 'herdr sessions' });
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
      page: 'security',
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
    renderWith({ page: 'security', lock });
    expect(screen.getByRole('button', { name: 'Sign out everywhere' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Sign out other browsers' })).toBeNull();
    act(() => lock.show({ state: 'open' }));
    expect(screen.getByRole('button', { name: 'Sign out other browsers' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Sign out everywhere' })).toBeNull();
  });

  it('lists every machine change, dismissed or not, and what to do if it was not you', async () => {
    renderWith({
      page: 'security',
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

  it('shows the latest five machine changes until all are asked for', async () => {
    const changes = Array.from({ length: 7 }, (_, i) => ({ ...ADDED, seq: 50 - i, alias: `m${i}` }));
    renderWith({
      page: 'security',
      sessions: async () => ({ ...LIST, machine_changes: changes, machine_changes_more: true }),
    });
    const shown = async () =>
      within(await screen.findByRole('list', { name: 'Machine changes' }))
        .getAllByRole('listitem')
        .map((li) => li.textContent);
    expect(await shown()).toEqual(changes.slice(0, 5).map((n) => noticeText(n)));
    expect(screen.queryByText('The 7 most recent.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show all 7' }));
    expect(await shown()).toHaveLength(7);
    expect(screen.getByText('The 7 most recent.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Show all/ })).toBeNull();
  });

  it('this browser comes first among the sign-ins, with its own way out on its row', async () => {
    const signOut = vi.fn();
    renderWith({ page: 'security', signOut });
    const rows = within(await screen.findByRole('list', { name: 'Sessions' })).getAllByRole('listitem');
    expect(rows.map((li) => within(li).queryByText('This session') !== null)).toEqual([true, false]);
    fireEvent.click(within(rows[0] as HTMLElement).getByRole('button', { name: 'Sign out of this browser' }));
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole('button', { name: 'Sign out of this browser' })).toHaveLength(1);
  });

  it.each<[string, () => Promise<SessionListResponse>]>([
    ['is not here yet', () => new Promise(() => {})],
    ['cannot be read', () => Promise.reject(new Error('no'))],
    ['leaves this browser out', async () => ({ ...LIST, sessions: LIST.sessions.slice(0, 1) })],
  ])('this browser can be signed out while the list of sign-ins %s', async (_, sessions) => {
    const signOut = vi.fn();
    renderWith({ page: 'security', signOut, sessions });
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Sign out of this browser' }));
    expect(signOut).toHaveBeenCalledTimes(1);
  });

  it('Sharing: what is over is folded', async () => {
    renderWith({ page: 'sharing', shares: [shareN(1, { state: 'ended', ended_at: NOW })] });
    const history = await screen.findByRole('button', { name: /^History/ });
    expect(history.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('list', { name: 'History' })).toBeNull();
    fireEvent.click(history);
    expect(screen.getByRole('list', { name: 'History' })).toBeTruthy();
  });
});

describe('the new terminal renderer', () => {
  it('is off unless chosen, a switch of this device kept in its storage, and off again when turned off', async () => {
    localStorage.clear();
    renderWith({ page: 'appearance', staging: true });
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
    renderWith({ page: 'appearance' });
    expect(screen.queryByRole('switch', { name: 'New terminal renderer' })).toBeNull();
    expect(newRendererOn(false)).toBe(false);
    localStorage.clear();
  });
});

describe('Settings: whether this browser is trusted', () => {
  const TONIGHT = new Date(2026, 11, 22, 21, 40).getTime();
  const at = new Date(TONIGHT).toLocaleTimeString(undefined, { timeStyle: 'short' });

  it('trusted: says so, and Stop trusting works at once', async () => {
    const stopTrusting = vi.fn();
    renderWith({ page: 'security', stopTrusting });
    expect(screen.getByText('You trust this browser.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Stop trusting' }));
    expect(stopTrusting).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('link', { name: 'Trust this browser' })).toBeNull();
  });

  it('no longer trusted, and not confirmed: what was opened in its own tab is named while it can go on', () => {
    const lock = fakeLock({ trusted: false });
    const waiting = 'You stopped trusting this browser. Waiting for that to be confirmed.';
    renderWith({ page: 'security', lock });
    expect(screen.getByText(waiting)).toBeTruthy();
    cleanup();
    markDelegated(localStorage, Math.floor(Date.now() / 1000) + 86_400);
    renderWith({ page: 'security', lock });
    expect(screen.getByText(`${waiting} ${delegatedLine(localStorage)}`)).toBeTruthy();
    localStorage.clear();
  });

  it('not trusted: says until when, and trusting goes through the provider', () => {
    const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    renderWith({ page: 'security', endsAt: TONIGHT });
    expect(
      screen.getByText(`You're signed in here until ${at}, or until you close this browser.`),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Stop trusting' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Trust this browser' }));
    expect(to.mock.calls).toEqual([
      [expect.stringMatching(/^\/auth\/step-up\?return_to=%2Fsettings%2Fsecurity%3Fback%3D[0-9a-f-]{36}$/)],
    ]);
    to.mockRestore();
    sessionStorage.clear();
  });

  it('not trusted: where the press cannot be kept it goes nowhere, and says so', () => {
    const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
    vi.stubGlobal('sessionStorage', undefined);
    renderWith({ page: 'security', endsAt: TONIGHT });
    fireEvent.click(screen.getByRole('button', { name: 'Trust this browser' }));
    expect(screen.getByRole('alert').textContent).toBe("This browser couldn't be trusted. Try again.");
    expect(to).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    to.mockRestore();
  });

  it('not trusted: no notifications are offered', () => {
    vi.stubGlobal('Notification', { permission: 'default', requestPermission: vi.fn() });
    try {
      renderWith({ page: 'notifications', endsAt: TONIGHT, agentView: true });
      expect(screen.getByText(ONLY_TRUSTED)).toBeTruthy();
      expect(screen.queryByRole('switch')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('the sign-ins of trusted browsers are marked', async () => {
    const [first, second] = LIST.sessions;
    if (first === undefined || second === undefined) throw new Error('two sessions');
    renderWith({
      page: 'security',
      sessions: async () => ({ ...LIST, sessions: [{ ...first, short: true }, second] }),
    });
    const rows = within(await screen.findByRole('list', { name: 'Sessions' })).getAllByRole('listitem');
    expect(rows.map((r) => within(r).queryByText('Trusted') !== null)).toEqual([true, false]);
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
