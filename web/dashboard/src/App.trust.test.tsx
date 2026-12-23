// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import type { DashboardConfig, Provider } from './lib/config';
import { IdbLockStore } from './lock/store';
import { notifyKey } from './runtime/notify';
import { SESSION_CHANNEL } from './session/signout';
import { askOnReturn, toAsk } from './session/trust';
import { FakeIdb } from './test-idb';

const GOOGLE: Provider = { slug: 'google', name: 'Google', mark: 'google' };
const GITHUB: Provider = { slug: 'github', name: 'GitHub', mark: 'github' };
const CFG: DashboardConfig = {
  cpOrigin: 'https://app.lem.test',
  originSuffix: '.apps.lem.test',
  originPort: '',
  build: 'test',
  providers: [GOOGLE, GITHUB],
  installCommand: null,
  site: null,
  staging: false,
};
const USER = 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U1';
const HOUR = 60 * 60_000;

const json = (v: object, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
const problem = (status: number, code: string) =>
  json({ type: 'about:blank', title: code, status, code }, status);

class FakeSocket extends EventTarget {
  static all: FakeSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  constructor() {
    super();
    FakeSocket.all.push(this);
  }
  send() {}
  close() {}
}

// The control plane's side of it: what a session is, and what each answer does.
function server({ short = true, open = true, endsIn = 12 * HOUR } = {}) {
  const s = { short, open, out: false, endsAt: Date.now() + endsIn, seen: [] as string[], trustFails: 0 };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input instanceof Request ? input.url : input), CFG.cpOrigin).pathname;
      s.seen.push(path);
      if (path === '/auth/logout') {
        s.out = true;
        return new Response(null, { status: 204 });
      }
      if (s.out) return problem(401, 'unauthenticated');
      switch (path) {
        case '/v1/me':
          return json({
            user: { id: USER, issuer: 'https://id.example', name: 'Ada' },
            tenant: { id: 't_01JDX5Q0Z8K3M4N5P6R7S8T9U1', name: 'Ada' },
            step_up_fresh: true,
            cp_origin: CFG.cpOrigin,
            session_id: `sd_${'A'.repeat(20)}`,
            ...(s.short ? { short_session: { ends_at: s.endsAt } } : {}),
            ...(s.short && s.open ? { can_trust: true } : {}),
          });
        case '/v1/session/trust':
          if (s.trustFails-- > 0) return problem(503, 'unavailable');
          if (!s.open) return problem(401, 'reauth_required');
          s.short = s.open = false;
          return new Response(null, { status: 204 });
        case '/v1/session/untrust':
          s.short = true;
          s.open = false;
          return new Response(null, { status: 204 });
        case '/v1/sessions':
          return json({ provider: 'GitHub', sessions: [] });
        case '/v1/machines':
          return json({ machines: [] });
        default:
          return problem(404, 'not_found');
      }
    }),
  );
  return s;
}

const question = () => screen.findByRole('heading', { name: 'Trust this browser?' });
// The sidebar's and the top bar's: no stylesheet hides either here.
const inside = async () =>
  (await screen.findAllByRole('button', { name: /^Account menu/ }))[0] as HTMLElement;
const asked = () => screen.queryByRole('heading', { name: 'Trust this browser?' }) !== null;
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

async function signOutHere() {
  fireEvent.click(await inside());
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
  await screen.findByRole('link', { name: 'Sign in with Google' }, { timeout: 5000 });
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  FakeSocket.all = [];
  history.replaceState(null, '', '/');
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('indexedDB', new FakeIdb().asFactory());
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Trust this browser?', () => {
  it.each(['/settings', '/i', '/add', `/tab/t${'a'.repeat(20)}`])(
    'comes before %s, and nothing of the account is read or opened until it is answered',
    async (path) => {
      history.replaceState(null, '', path);
      const s = server();
      askOnReturn(sessionStorage);
      render(<App cfg={CFG} />);
      await question();
      expect(document.activeElement).toBe(document.body);
      expect(s.seen).toEqual(['/v1/me']);
      expect(FakeSocket.all).toEqual([]);
      press('Trust');
      await inside();
      expect(location.pathname).toBe(path);
      expect(s.short).toBe(false);
      expect(asked()).toBe(false);
    },
  );

  it('Not now leaves the session short and is never asked again, whatever is loaded next', async () => {
    const s = server();
    askOnReturn(sessionStorage);
    render(<App cfg={CFG} />);
    await question();
    press('Not now');
    await inside();
    expect(s.seen).toContain('/v1/session/untrust');
    expect(s.short).toBe(true);
    cleanup();
    askOnReturn(sessionStorage);
    render(<App cfg={CFG} />);
    await inside();
    expect(asked()).toBe(false);
  });

  it('Not now that cannot be sent holds nobody up, and is sent again', async () => {
    const s = server();
    askOnReturn(sessionStorage);
    render(<App cfg={CFG} />);
    await question();
    const was = globalThis.fetch;
    vi.stubGlobal('fetch', async (i: RequestInfo | URL, init?: RequestInit) => {
      if (String(i).includes('untrust')) throw new TypeError('offline');
      return was(i, init);
    });
    press('Not now');
    await inside();
    expect(s.open).toBe(true);
    vi.stubGlobal('fetch', was);
    await waitFor(() => expect(s.open).toBe(false), { timeout: 3000 });
  });

  it('is not shown where the browser is trusted, nor in a tab that did not sign in', async () => {
    server({ short: false });
    askOnReturn(sessionStorage);
    render(<App cfg={CFG} />);
    await inside();
    expect(asked()).toBe(false);
    cleanup();
    server();
    render(<App cfg={CFG} />);
    await inside();
    expect(asked()).toBe(false);
  });

  it('a reload without an answer asks again', async () => {
    server();
    askOnReturn(sessionStorage);
    render(<App cfg={CFG} />);
    await question();
    cleanup();
    render(<App cfg={CFG} />);
    await question();
  });

  it('a Trust the server refuses trusts nothing: a new sign-in, or on without', async () => {
    const s = server();
    askOnReturn(sessionStorage);
    render(<App cfg={CFG} />);
    await question();
    s.open = false;
    press('Trust');
    await screen.findByText('Sign in again to trust this browser.');
    expect(screen.queryByRole('button', { name: 'Trust' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Sign in again' })).toBeTruthy();
    press('Not now');
    await inside();
    expect(s.short).toBe(true);
  });

  it('a Trust that failed can be tried again', async () => {
    const s = server();
    s.trustFails = 1;
    askOnReturn(sessionStorage);
    render(<App cfg={CFG} />);
    await question();
    press('Trust');
    await screen.findByText("This browser couldn't be trusted. Try again.");
    press('Trust');
    await inside();
    expect(s.short).toBe(false);
  });

  it('answered in another tab: this one goes on without it', async () => {
    const s = server();
    askOnReturn(sessionStorage);
    render(<App cfg={CFG} />);
    await question();
    s.open = false;
    const other = new BroadcastChannel(SESSION_CHANNEL);
    other.postMessage('trust');
    await inside();
    other.close();
  });

  it('every sign-in from the sign-in page ends in it', async () => {
    const s = server();
    s.out = true;
    render(<App cfg={CFG} />);
    const link = await screen.findByRole('link', { name: 'Sign in with Google' });
    link.addEventListener('click', (e) => e.preventDefault());
    fireEvent.click(link);
    expect(toAsk(sessionStorage, { short_session: { ends_at: 1 }, can_trust: true })).toBe(true);
  });
});

describe('a browser that is not trusted', () => {
  it('turns off the notifications an earlier sign-in had on', async () => {
    localStorage.setItem(notifyKey(USER), 'on');
    server({ open: false });
    render(<App cfg={CFG} />);
    await inside();
    expect(localStorage.getItem(notifyKey(USER))).toBeNull();
  });

  it('Sign out leaves nothing of the account, says so, and names the provider it cannot sign out of', async () => {
    const s = server({ open: false });
    render(<App cfg={CFG} />);
    await inside();
    await waitFor(() => expect(s.seen).toContain('/v1/sessions'));
    localStorage.setItem('lem.look.v1', '{}');
    await signOutHere();
    expect(
      screen.getByText("You're signed out, and your account was removed from this browser."),
    ).toBeTruthy();
    expect(screen.getByText('You may still be signed in to GitHub here.')).toBeTruthy();
    expect(Object.keys(localStorage)).toEqual(['lem.lock-outs.v1']);
    expect(Object.keys(sessionStorage)).toEqual([]);
  });

  it('says that the account was removed once Lock’s part is, and not while a Change waits here', async () => {
    const bytes = new Uint8Array(32).fill(1);
    for (const waiting of [false, true]) {
      localStorage.setItem(`lem.lock.v1:${USER}`, 'over');
      const store = new IdbLockStore();
      await store.keepChain({ account: USER, lockId: bytes, first: bytes, genesis: bytes, changes: [] });
      if (waiting) await store.keepPending(USER, bytes, { lockId: bytes, changes: [] });
      server({ open: false });
      render(<App cfg={CFG} />);
      await inside();
      await signOutHere();
      expect(screen.queryByText(/your account was removed/) === null).toBe(waiting);
      expect((await store.chain(USER)) === null).toBe(!waiting);
      cleanup();
    }
  });

  it('a trusted one says neither', async () => {
    server({ short: false });
    render(<App cfg={CFG} />);
    await inside();
    await signOutHere();
    expect(screen.queryByText(/your account was removed|may still be signed in/)).toBeNull();
  });

  it('ended by the server under an open page: the signed-out page, once, and nothing is asked after', async () => {
    history.replaceState(null, '', '/apps');
    const s = server({ open: false, endsIn: 1500 });
    render(<App cfg={CFG} />);
    await inside();
    await screen.findByText(/^You'll be signed out here at /);
    s.out = true;
    await screen.findByText('You were signed out after 12 hours.', {}, { timeout: 5000 });
    expect(location.pathname).toBe('/apps');
    const calls = s.seen.length;
    await new Promise((r) => setTimeout(r, 1500));
    expect(s.seen.length).toBe(calls);
    expect(Object.keys(localStorage)).toEqual(['lem.lock-outs.v1']);
  }, 15_000);

  it('Stop trusting in another tab is followed here, and the page stays up', async () => {
    const s = server({ short: false });
    history.replaceState(null, '', '/settings');
    render(<App cfg={CFG} />);
    await screen.findByText('You trust this browser.');
    s.short = true;
    s.open = false;
    const other = new BroadcastChannel(SESSION_CHANNEL);
    other.postMessage('trust');
    await screen.findByText(/^You're signed in here until /);
    other.close();
  });
});
