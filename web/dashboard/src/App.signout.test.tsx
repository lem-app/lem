// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { HttpApi } from './api/client';
import { SESSION_ENDED, SignalingSocket } from './api/signaling';
import type { DashboardConfig } from './lib/config';
import { pageKeyAt } from './runtime/app-pages';
import { pushEnv } from './runtime/push';
import { LockKeeper } from './lock/core';
import { WorkspaceSync } from './runtime/workspace-sync';
import { captureInvitation, invitationToken } from './lib/sharing';
import { LOGOUT_KEY } from './session/origins';
import { SESSION_CHANNEL } from './session/signout';
import { FakeIdb } from './test-idb';
import { SHR, TOKEN } from './test-sharing';

const CFG: DashboardConfig = {
  cpOrigin: 'https://app.lem.test',
  originSuffix: '.apps.lem.test',
  originPort: '',
  build: 'test',
  providers: [{ slug: 'google', name: 'Google' }],
  installCommand: null,
  site: null,
  staging: false,
};

const SESSION = {
  user: { id: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U1', issuer: 'https://id.example', name: 'Ada' },
  tenant: { id: 't_01JDX5Q0Z8K3M4N5P6R7S8T9U1', name: 'Ada' },
  step_up_fresh: true,
  cp_origin: CFG.cpOrigin,
  sharing: true,
};

const problem = (status: number, code: string) =>
  new Response(JSON.stringify({ type: 'about:blank', title: code, status, code }), {
    status,
    headers: { 'content-type': 'application/problem+json' },
  });

function keep() {
  sessionStorage.setItem(
    'lem-share-draft',
    JSON.stringify({
      machineId: 'm_1',
      resourceId: 'trm_1',
      email: '',
      role: 'terminal.viewer',
      lifetime: 3600,
    }),
  );
  sessionStorage.setItem(`lem-pending-open:${SHR}`, String(Date.now()));
  sessionStorage.setItem('lem-invitation', TOKEN);
  sessionStorage.setItem('lem.add', ADD);
  sessionStorage.setItem(APP_PAGE, 'AAAAAAAAAAAAAAAAAAAAAA');
}
const kept = () => ({
  draft: sessionStorage.getItem('lem-share-draft'),
  marker: sessionStorage.getItem(`lem-pending-open:${SHR}`),
  invitation: sessionStorage.getItem('lem-invitation'),
  add: sessionStorage.getItem('lem.add'),
  page: sessionStorage.getItem(APP_PAGE),
});
const NONE = { draft: null, marker: null, invitation: null, add: null, page: null };
const APP_PAGE = pageKeyAt(SESSION.user.id, 'pane', 'app');
const ADD = 'A'.repeat(43);

class FakeSocket extends EventTarget {
  readyState = 0;
  send() {}
  close() {}
}

function serve(
  me: () => Promise<Response>,
  rest: (url: string) => Response | Promise<Response> = () => problem(404, 'not_found'),
) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith('/v1/me')) return me();
      if (url.includes('/auth/logout')) return new Response(null, { status: 204 });
      return rest(url);
    }),
  );
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  history.replaceState(null, '', '/');
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a tab signed out any way forgets what it kept for sharing', () => {
  it('no session on load', async () => {
    keep();
    serve(async () => problem(401, 'unauthenticated'));
    render(<App cfg={CFG} />);
    await waitFor(() => expect(kept()).toEqual(NONE));
  });

  it('no session, the invitation page opened with its link: that link stays (the invitee signs in for it)', async () => {
    keep();
    history.replaceState(null, '', '/i');
    serve(async () => problem(401, 'unauthenticated'));
    render(<App cfg={CFG} invitationCaptured />);
    await waitFor(() => expect(kept().draft).toBeNull());
    expect(kept()).toEqual({ draft: null, marker: null, invitation: TOKEN, add: null, page: null });
  });

  it('no session, the add page opened with its link: that link stays (the person signs in for it)', async () => {
    keep();
    history.replaceState(null, '', '/add');
    serve(async () => problem(401, 'unauthenticated'));
    render(<App cfg={CFG} addCaptured />);
    await waitFor(() => expect(kept().draft).toBeNull());
    expect(kept()).toEqual({ draft: null, marker: null, invitation: null, add: ADD, page: null });
  });

  it('no session, the add page opened bare: a link kept from before goes', async () => {
    keep();
    history.replaceState(null, '', '/add');
    serve(async () => problem(401, 'unauthenticated'));
    render(<App cfg={CFG} />);
    await waitFor(() => expect(kept()).toEqual(NONE));
  });

  it('no session, the invitation page opened bare: a token kept from before goes, and none is shown', async () => {
    keep();
    history.replaceState(null, '', '/i');
    serve(async () => problem(401, 'unauthenticated'));
    render(<App cfg={CFG} />);
    await waitFor(() => expect(kept()).toEqual(NONE));
    expect(invitationToken(sessionStorage)).toBeNull();
  });

  it('no session, the invitation page opened with a bad link: a token kept from before goes', async () => {
    keep();
    history.replaceState(null, '', '/i#not-a-token');
    const captured = captureInvitation(location, history, sessionStorage);
    serve(async () => problem(401, 'unauthenticated'));
    render(<App cfg={CFG} invitationCaptured={captured} />);
    await waitFor(() => expect(kept()).toEqual(NONE));
    expect(location.hash).toBe('');
  });

  // A phone left subscribed would go on being told of the sessions of whoever was signed in.
  it('no session on load: this browser’s push subscription is ended and its key deleted', async () => {
    const unsubscribe = vi.fn(() => Promise.resolve(true));
    const clear = vi.fn(() => Promise.resolve());
    const was = pushEnv.deps;
    pushEnv.deps = () => ({
      ...was(),
      manager: {
        getSubscription: () =>
          Promise.resolve({ endpoint: 'https://web.push.apple.com/abc', getKey: () => null, unsubscribe }),
        subscribe: () => Promise.reject(new Error('not asked')),
      },
      store: { get: () => Promise.resolve(null), put: () => Promise.resolve(), clear },
    });
    try {
      serve(async () => problem(401, 'unauthenticated'));
      render(<App cfg={CFG} />);
      await waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(clear).toHaveBeenCalled());
    } finally {
      pushEnv.deps = was;
    }
  });

  // What names-store.ts keeps, of this user and of one before.
  const seeded = () => {
    const idb = new FakeIdb();
    const records = new Map<unknown, unknown>([
      [SESSION.user.id, 'mine'],
      ['u_before', 'theirs'],
    ]);
    idb.dbs.set('lem-names', new Map([['accounts', records]]));
    vi.stubGlobal('indexedDB', idb.asFactory());
    const has = (id: string) => idb.value('lem-names', 'accounts', id) !== undefined;
    return {
      mine: () => has(SESSION.user.id),
      before: () => has('u_before'),
      signIn: (id: string) => idb.dbs.get('lem-names')?.get('accounts')?.set(id, 'theirs'),
      has,
    };
  };
  const signedIn = async () =>
    new Response(JSON.stringify(SESSION), { status: 200, headers: { 'content-type': 'application/json' } });

  it('no session on load: the account keys go', async () => {
    const kept = seeded();
    serve(async () => problem(401, 'unauthenticated'));
    render(<App cfg={CFG} />);
    await waitFor(() => expect(kept.mine() || kept.before()).toBe(false));
  });

  it("another tab's sign-out: the account keys go", async () => {
    const kept = seeded();
    serve(() => new Promise<Response>(() => {}));
    render(<App cfg={CFG} />);
    const other = new BroadcastChannel(SESSION_CHANNEL);
    other.postMessage('signout');
    await waitFor(() => expect(kept.mine() || kept.before()).toBe(false));
    other.close();
  });

  it("signed in: another account's keys go, this one's stay", async () => {
    const kept = seeded();
    serve(signedIn, () => new Response(null, { status: 503 }));
    render(<App cfg={CFG} />);
    await waitFor(() => expect(kept.before()).toBe(false));
    expect(kept.mine()).toBe(true);
  });

  it('signed in: the page keys another user left in this tab go, this one’s stay', async () => {
    const theirs = pageKeyAt('u_before', 'pane', 'app');
    sessionStorage.setItem(theirs, 'AAAAAAAAAAAAAAAAAAAAAA');
    sessionStorage.setItem(APP_PAGE, 'AAAAAAAAAAAAAAAAAAAAAA');
    serve(signedIn, () => new Response(null, { status: 503 }));
    render(<App cfg={CFG} />);
    await waitFor(() => expect(sessionStorage.getItem(theirs)).toBeNull());
    expect(sessionStorage.getItem(APP_PAGE)).toBe('AAAAAAAAAAAAAAAAAAAAAA');
  });

  it("another user signed in elsewhere: this page's account keys go", async () => {
    const kept = seeded();
    serve(signedIn, () => problem(403, 'user_mismatch'));
    render(<App cfg={CFG} />);
    await waitFor(() => expect(kept.mine()).toBe(false), { timeout: 3000 });
  });

  it("another user signed in elsewhere: that user's own keys stay", async () => {
    const kept = seeded();
    serve(signedIn, async () => {
      // This page's own load is over: what it removed is not what the test is about.
      await waitFor(() => expect(kept.before()).toBe(false));
      kept.signIn('u_other');
      return problem(403, 'user_mismatch');
    });
    render(<App cfg={CFG} />);
    await screen.findByText(/Someone signed in to Lem in another tab/, {}, { timeout: 3000 });
    await waitFor(() => expect(kept.mine()).toBe(false));
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(kept.has('u_other')).toBe(true);
  });

  it("another tab's sign-out", async () => {
    keep();
    serve(() => new Promise<Response>(() => {}));
    render(<App cfg={CFG} />);
    const other = new BroadcastChannel(SESSION_CHANNEL);
    other.postMessage('signout');
    await waitFor(() => expect(kept()).toEqual(NONE));
    other.close();
  });

  it('a sign-out left unfinished, finished as the page loads', async () => {
    keep();
    localStorage.setItem(LOGOUT_KEY, JSON.stringify({ at: Date.now(), session: null, attempts: 0 }));
    serve(async () => problem(401, 'unauthenticated'));
    render(<App cfg={CFG} />);
    await waitFor(() => expect(kept()).toEqual(NONE));
  });

  it('a sign-out left unfinished, finished later (the page shown again)', async () => {
    let calls = 0;
    serve(() =>
      calls++ === 0 ? new Promise<Response>(() => {}) : Promise.resolve(problem(401, 'unauthenticated')),
    );
    render(<App cfg={CFG} />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    keep();
    localStorage.setItem(LOGOUT_KEY, JSON.stringify({ at: Date.now(), session: null, attempts: 0 }));
    window.dispatchEvent(new Event('pageshow'));
    await waitFor(() => expect(kept()).toEqual(NONE));
  });

  it('another user signed in elsewhere', async () => {
    serve(
      async () =>
        new Response(JSON.stringify(SESSION), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      () => problem(403, 'user_mismatch'),
    );
    keep();
    render(<App cfg={CFG} />);
    await waitFor(() => expect(kept()).toEqual(NONE), { timeout: 3000 });
  });
});

describe('a session that ends under the page', () => {
  const signedIn = () => Response.json(SESSION);
  const signedOut = () => screen.findByRole('link', { name: 'Sign in with Google' }, { timeout: 3000 });
  const inShell = () => screen.findAllByRole('navigation', { name: 'Main' }, { timeout: 3000 });
  const settle = () => act(() => new Promise((r) => setTimeout(r, 50)));

  it('while it loads: the first 401 leads to the sign-in screen', async () => {
    keep();
    let calls = 0;
    serve(
      async () => (calls++ === 0 ? signedIn() : problem(401, 'unauthenticated')),
      () => problem(401, 'unauthenticated'),
    );
    render(<App cfg={CFG} />);
    await signedOut();
    expect(kept()).toEqual(NONE);
  });

  it('once it has settled: the next 401 does', async () => {
    let over = false;
    serve(
      async () => (over ? problem(401, 'unauthenticated') : signedIn()),
      () => (over ? problem(401, 'unauthenticated') : problem(404, 'not_found')),
    );
    render(<App cfg={CFG} />);
    await inShell();
    await settle();
    over = true;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60 * 60_000);
    act(() => void window.dispatchEvent(new Event('focus')));
    await signedOut();
  });

  it('as the control plane closes its socket: the sign-in of the page ends with it', async () => {
    let over = false;
    let looks = 0;
    serve(async () => (over ? (looks++, problem(401, 'unauthenticated')) : signedIn()));
    const closed = new Set<(code: number, reopens: boolean) => void>();
    vi.spyOn(SignalingSocket.prototype, 'onClose').mockImplementation((fn) => {
      closed.add(fn);
      return () => closed.delete(fn);
    });
    const ends = [
      vi.spyOn(HttpApi.prototype, 'close'),
      vi.spyOn(SignalingSocket.prototype, 'close'),
      vi.spyOn(WorkspaceSync.prototype, 'stop'),
      vi.spyOn(LockKeeper.prototype, 'close'),
    ];
    localStorage.setItem('lem.look.v1', '{}');
    render(<App cfg={CFG} />);
    await inShell();
    await settle();
    over = true;
    act(() => closed.forEach((fn) => fn(1006, true)));
    await settle();
    for (const end of ends) expect(end).not.toHaveBeenCalled();
    act(() => closed.forEach((fn) => fn(SESSION_ENDED, false)));
    await signedOut();
    for (const end of ends) expect(end).toHaveBeenCalledOnce();
    expect(looks, 'its own answer sets off another look').toBe(1);
    expect(localStorage.getItem('lem.look.v1'), 'a trusted browser keeps what it has').toBe('{}');
  });

  it('a 401 of a session that is still there (its cookie changed under the request) leaves the page', async () => {
    let refused = 0;
    serve(
      async () => signedIn(),
      () => (refused++, problem(401, 'unauthenticated')),
    );
    render(<App cfg={CFG} />);
    await inShell();
    await settle();
    expect(refused).toBeGreaterThan(0);
    expect(screen.queryByRole('link', { name: 'Sign in with Google' })).toBeNull();
  });

  it('a step-up asked for is no end: the session is not even looked at', async () => {
    let looks = 0;
    serve(
      async () => (looks++ === 0 ? signedIn() : problem(401, 'unauthenticated')),
      () => problem(401, 'reauth_required'),
    );
    render(<App cfg={CFG} />);
    await inShell();
    await settle();
    expect(looks).toBe(1);
    expect(screen.queryByRole('link', { name: 'Sign in with Google' })).toBeNull();
  });
});
