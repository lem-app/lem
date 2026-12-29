// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { HttpApi } from './api/client';
import { SESSION_ENDED, SignalingSocket } from './api/signaling';
import type { DashboardConfig, Provider } from './lib/config';
import { LockKeeper } from './lock/core';
import { IdbLockStore } from './lock/store';
import { noteTrust, oweUntrust, trustNow } from './lock/trust';
import { notifyKey } from './runtime/notify';
import { keepsScreens } from './runtime/screens-pref';
import {
  Pusher,
  forgetPush,
  pushEnv,
  type PushDeps,
  type PushKey,
  type PushSubscriptionLike,
} from './runtime/push';
import { WorkspaceSync } from './runtime/workspace-sync';
import { recordOrigin, pendingClears } from './session/origins';
import { SESSION_CHANNEL } from './session/signout';
import { askOnReturn, owesNo, toAsk } from './session/trust';
import { leavePage } from './lib/sharing';
import { markUntrusted, untrustedUser } from './session/untrusted';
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
const OTHER = 'u_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ';
// Each its own: a page of an earlier test may still have a Not now to send.
let sessions = 0;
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
// asked: whether the person ever said that they trust the browser, which a sign-in from before that did not.
function server({ short = true, asked = true, endsIn = 12 * HOUR } = {}) {
  const s = {
    id: `sd_${String(++sessions).padStart(20, 'A')}`,
    short,
    steppedUp: false,
    untrusts: 0,
    out: false,
    endsAt: Date.now() + endsIn,
    seen: [] as string[],
    trustFails: 0,
  };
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
            step_up_fresh: !s.short || s.steppedUp,
            cp_origin: CFG.cpOrigin,
            session_id: s.id,
            ...(s.short
              ? { short_session: { ends_at: s.endsAt } }
              : asked
                ? { screen_half: 'A'.repeat(43) }
                : {}),
            lock: true,
          });
        case '/v1/session/trust':
          if (s.trustFails-- > 0) return problem(503, 'unavailable');
          if (!s.short || !s.steppedUp) return problem(401, 'reauth_required');
          s.short = false;
          return new Response(null, { status: 204 });
        case '/v1/session/untrust':
          s.untrusts++;
          s.short = true;
          s.steppedUp = false;
          return new Response(null, { status: 204 });
        case '/v1/sessions':
          return json({
            provider: 'GitHub',
            sessions: [
              { session_id: s.id, signed_in_at: 0, current: true, ...(s.short ? { short: true } : {}) },
            ],
          });
        case '/v1/machines':
          return json({ machines: [] });
        default:
          return problem(404, 'not_found');
      }
    }),
  );
  return s;
}

// The next request to a path has its answer replaced, or lost. `heard`: the control plane acts on it.
function spoil(path: string, answer: Response | null, heard = false) {
  const was = globalThis.fetch;
  vi.stubGlobal('fetch', async (i: RequestInfo | URL, init?: RequestInit) => {
    if (!String(i).endsWith(path)) return was(i, init);
    vi.stubGlobal('fetch', was);
    if (heard) await was(i, init);
    if (answer === null) throw new TypeError('offline');
    return answer;
  });
}

const question = () => screen.findByRole('heading', { name: 'Trust this browser?' });
// The sidebar's and the top bar's: no stylesheet hides either here.
const inside = async () =>
  (await screen.findAllByRole('button', { name: /^Account menu/ }))[0] as HTMLElement;
const asked = () => screen.queryByRole('heading', { name: 'Trust this browser?' }) !== null;
// This browser's row in Settings. Its buttons stand below the list until that is read.
const onItsRow = async (name: string) =>
  within(await screen.findByRole('list', { name: 'Sessions' })).getByRole('button', { name });
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

// Trust is pressed, and the page is left for the provider.
let left: string[] = [];
function pressTrust(): string {
  press('Trust');
  const to = new URL(left.at(-1) ?? '', CFG.cpOrigin);
  expect(to.pathname).toBe('/auth/step-up');
  cleanup();
  return to.searchParams.get('return_to') ?? '';
}
function load(path: string) {
  history.replaceState(null, '', path);
  render(<App cfg={CFG} />);
}
// As the control plane: only a step-up that was completed comes back to where it was to.
function comeBack(s: { steppedUp: boolean }, to: string) {
  s.steppedUp = true;
  load(to);
}
async function asking() {
  const s = server();
  askOnReturn(sessionStorage);
  render(<App cfg={CFG} />);
  await question();
  return s;
}

async function signOutHere() {
  fireEvent.click(await inside());
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
  await screen.findByRole('link', { name: 'Sign in with Google' }, { timeout: 5000 });
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  FakeSocket.all = [];
  left = [];
  vi.spyOn(leavePage, 'to').mockImplementation((url) => void left.push(url));
  history.replaceState(null, '', '/');
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('indexedDB', new FakeIdb().asFactory());
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Trust this browser?', () => {
  it.each(['/', '/settings/security', '/i', '/add', `/tab/t${'a'.repeat(20)}`])(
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
      const to = pressTrust();
      expect(s.seen, 'the press alone asked for something').toEqual(['/v1/me']);
      expect(s.short).toBe(true);
      comeBack(s, to);
      await inside();
      expect(location.pathname + location.search).toBe(path);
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
    // Gone to sign in once more, and back without having done so.
    askOnReturn(sessionStorage, s.id);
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
    expect(s.untrusts).toBe(0);
    vi.stubGlobal('fetch', was);
    await waitFor(() => expect(s.untrusts).toBe(1), { timeout: 3000 });
  });

  it.each([429, 500, 503])('Not now answered with %s was not heard, and is sent again', async (status) => {
    const s = server();
    askOnReturn(sessionStorage);
    render(<App cfg={CFG} />);
    await question();
    spoil('/v1/session/untrust', problem(status, 'unavailable'));
    press('Not now');
    await inside();
    expect(s.untrusts).toBe(0);
    await waitFor(() => expect(s.untrusts).toBe(1), { timeout: 3000 });
  });

  it('Not now that was not heard is sent as the page loads again, before anything is shown', async () => {
    const s = server();
    askOnReturn(sessionStorage);
    render(<App cfg={CFG} />);
    await question();
    spoil('/v1/session/untrust', null);
    press('Not now');
    await inside();
    expect(s.untrusts).toBe(0);
    cleanup();
    // Gone to sign in for a new question, and back without having done so.
    askOnReturn(sessionStorage);
    render(<App cfg={CFG} />);
    await inside();
    expect(s.untrusts).toBe(1);
    expect(asked()).toBe(false);
  });

  it('Not now is not asked again while it is still to be heard, whatever the tab was to ask', async () => {
    const s = server();
    askOnReturn(sessionStorage);
    render(<App cfg={CFG} />);
    await question();
    spoil('/v1/session/untrust', null);
    press('Not now');
    await inside();
    cleanup();
    askOnReturn(sessionStorage);
    spoil('/v1/session/untrust', null);
    render(<App cfg={CFG} />);
    await inside();
    expect(s.untrusts).toBe(0);
    expect(asked()).toBe(false);
  });

  it('Not now still to be heard is dropped with the sign-in it was for', async () => {
    const s = server();
    askOnReturn(sessionStorage);
    render(<App cfg={CFG} />);
    await question();
    spoil('/v1/session/untrust', null);
    press('Not now');
    fireEvent.click(await inside());
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    expect(s.untrusts).toBe(0);
    expect(
      owesNo(sessionStorage, { session_id: s.id, step_up_fresh: false, short_session: { ends_at: 1 } }),
    ).toBe(false);
    await screen.findByRole('link', { name: 'Sign in with Google' }, { timeout: 5000 });
    expect(s.seen).not.toContain('/v1/session/untrust');
  });

  it('Not now still to be heard is dropped once the person has stepped up for something else', async () => {
    const s = server();
    askOnReturn(sessionStorage);
    render(<App cfg={CFG} />);
    await question();
    spoil('/v1/session/untrust', null);
    press('Not now');
    await inside();
    cleanup();
    s.steppedUp = true;
    render(<App cfg={CFG} />);
    await inside();
    expect(sessionStorage.getItem('lem.trust-no.v1')).toBeNull();
    // Past the first page's own first retry too.
    await new Promise((r) => setTimeout(r, 1500)); // wait-ok: proves an absence
    expect(s.untrusts).toBe(0);
    expect(s.steppedUp).toBe(true);
    // Long after, when that step-up no longer counts, it is not taken for one that is still owed.
    cleanup();
    s.steppedUp = false;
    render(<App cfg={CFG} />);
    await inside();
    expect(s.untrusts).toBe(0);
  });

  it("another tab's Trust that came first: Not now is told to the session it left", async () => {
    const s = server();
    askOnReturn(sessionStorage);
    render(<App cfg={CFG} />);
    await question();
    s.short = false;
    spoil('/v1/session/untrust', problem(401, 'unauthenticated'));
    press('Not now');
    await inside();
    expect(s.short).toBe(true);
  });

  it('Trust in a browser another tab has trusted meanwhile goes on', async () => {
    const s = await asking();
    const to = pressTrust();
    s.short = false;
    comeBack(s, to);
    await inside();
    expect(asked()).toBe(false);
    expect(s.seen).not.toContain('/v1/session/trust');
  });

  it('a Trust whose answer was lost: the browser is trusted, and the page goes on', async () => {
    const s = await asking();
    const to = pressTrust();
    spoil('/v1/session/trust', null, true);
    comeBack(s, to);
    await inside();
    expect(s.short).toBe(false);
    expect(asked()).toBe(false);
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

  it('a press given up at the provider trusts nothing: the question is there again', async () => {
    const s = await asking();
    const to = pressTrust();
    load('/');
    await question();
    expect(screen.queryByRole('alert')).toBeNull();
    cleanup();
    // The person signs in again after all, but for something else.
    comeBack(s, '/settings/security');
    await question();
    cleanup();
    comeBack(s, to);
    await question();
    expect(s.seen).not.toContain('/v1/session/trust');
    expect(s.short).toBe(true);
  });

  it('a press in Settings given up at the provider trusts nothing, though the person confirmed something else before', async () => {
    const s = server();
    s.short = true;
    s.steppedUp = true;
    load('/settings/security');
    fireEvent.click(await onItsRow('Trust this browser'));
    const to = new URL(left.at(-1) ?? '', CFG.cpOrigin).searchParams.get('return_to') ?? '';
    cleanup();
    load(to.split('?')[0] ?? '');
    await onItsRow('Trust this browser');
    expect(s.seen).not.toContain('/v1/session/trust');
    expect(s.short).toBe(true);
  });

  it('a press counts once', async () => {
    const s = await asking();
    const to = pressTrust();
    comeBack(s, to);
    await inside();
    cleanup();
    s.short = true;
    comeBack(s, to);
    await inside();
    expect(s.seen.filter((p) => p === '/v1/session/trust')).toHaveLength(1);
    expect(s.short).toBe(true);
    expect(location.search).toBe('');
  });

  it('a press is for the sign-in it was made in', async () => {
    await asking();
    const to = pressTrust();
    const other = server();
    comeBack(other, to);
    await question();
    expect(other.seen).not.toContain('/v1/session/trust');
  });

  it('Not now after a press that was given up takes it back', async () => {
    const s = await asking();
    press('Trust');
    press('Not now');
    await inside();
    cleanup();
    comeBack(s, new URL(left[0] ?? '', CFG.cpOrigin).searchParams.get('return_to') ?? '');
    await inside();
    expect(s.seen).not.toContain('/v1/session/trust');
    expect(s.short).toBe(true);
  });

  it.each([
    ['a sign-out', () => signOutHere()],
    [
      "another tab's sign-out",
      async () => {
        const other = new BroadcastChannel(SESSION_CHANNEL);
        other.postMessage('signout');
        await screen.findByRole('link', { name: 'Sign in with Google' });
        other.close();
      },
    ],
  ])('%s takes a press with it', async (_, signOut) => {
    server();
    load('/settings/security');
    fireEvent.click(await onItsRow('Trust this browser'));
    expect(sessionStorage.getItem('lem.step-up.v1')).not.toBeNull();
    await signOut();
    expect(sessionStorage.getItem('lem.step-up.v1')).toBeNull();
  });

  it('a press is a later word than a Not now still to be heard, also one said after a step-up', async () => {
    const s = server();
    s.steppedUp = true;
    askOnReturn(sessionStorage);
    render(<App cfg={CFG} />);
    await question();
    spoil('/v1/session/untrust', null);
    press('Not now');
    await inside();
    cleanup();
    load('/settings/security');
    spoil('/v1/session/untrust', null);
    fireEvent.click(await onItsRow('Trust this browser'));
    cleanup();
    const untrusts = s.untrusts;
    comeBack(s, new URL(left[0] ?? '', CFG.cpOrigin).searchParams.get('return_to') ?? '');
    await screen.findByText('You trust this browser.');
    // Past the first retry of the page that heard the Not now.
    await new Promise((r) => setTimeout(r, 1500)); // wait-ok: proves an absence
    expect(s.untrusts).toBe(untrusts);
    expect(s.short).toBe(false);
  });

  it('a Trust the server refuses trusts nothing, and can be tried again or left', async () => {
    const s = await asking();
    s.trustFails = 1;
    comeBack(s, pressTrust());
    await screen.findByText("This browser couldn't be trusted. Try again.");
    expect(s.short).toBe(true);
    comeBack(s, pressTrust());
    await inside();
    expect(s.short).toBe(false);
  });

  it('from Settings: applied on the way back, and the other tabs hear of it', async () => {
    const s = server();
    load('/settings/security');
    fireEvent.click(await onItsRow('Trust this browser'));
    const to = new URL(left[0] ?? '', CFG.cpOrigin).searchParams.get('return_to') ?? '';
    cleanup();
    const other = new BroadcastChannel(SESSION_CHANNEL);
    const heard = vi.fn();
    other.onmessage = (e) => heard(e.data);
    comeBack(s, to);
    await screen.findByText('You trust this browser.');
    expect(asked()).toBe(false);
    await waitFor(() => expect(heard).toHaveBeenCalledWith('trust'));
    other.close();
  });

  it('answered in another tab: this one goes on without it', async () => {
    server();
    askOnReturn(sessionStorage);
    render(<App cfg={CFG} />);
    await question();
    const other = new BroadcastChannel(SESSION_CHANNEL);
    other.postMessage('trust');
    await inside();
    other.close();
    cleanup();
    render(<App cfg={CFG} />);
    await inside();
    expect(asked(), 'a reload asks what was answered').toBe(false);
  });

  it('is not asked of a sign-in made elsewhere, once this tab came back without one', async () => {
    const s = server();
    s.out = true;
    askOnReturn(sessionStorage);
    render(<App cfg={CFG} />);
    await screen.findByRole('link', { name: 'Sign in with Google' });
    cleanup();
    s.out = false;
    render(<App cfg={CFG} />);
    await inside();
    expect(asked()).toBe(false);
  });

  it('every sign-in from the sign-in page ends in it', async () => {
    const s = server();
    s.out = true;
    render(<App cfg={CFG} />);
    const link = await screen.findByRole('link', { name: 'Sign in with Google' });
    link.addEventListener('click', (e) => e.preventDefault());
    fireEvent.click(link);
    expect(toAsk(sessionStorage, { session_id: s.id, short_session: { ends_at: 1 } })).toBe(true);
  });
});

describe("It's my device, on the way to turning Lock on", { timeout: 15_000 }, () => {
  const OWN = 'Is this your own device?';
  const onLock = () => screen.queryByRole('dialog', { name: OWN }) ?? screen.queryByRole('dialog');
  const turnOn = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on Lock' }));
    await screen.findByRole('dialog', { name: OWN });
  };
  async function mine(): Promise<string> {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    await turnOn();
    const own = screen.getByRole('button', { name: "It's my device" });
    await waitFor(() => expect(own.getAttribute('aria-disabled')).toBe('false'), {
      timeout: 4000,
    });
    fireEvent.pointerDown(own);
    fireEvent.click(own, { detail: 1 });
    const to = new URL(left.at(-1) ?? '', CFG.cpOrigin);
    expect(to.pathname).toBe('/auth/step-up');
    cleanup();
    return to.searchParams.get('return_to') ?? '';
  }
  const inSettings = () => {
    const s = server();
    load('/settings/lock');
    return s;
  };

  it('trusts the browser on the way back, and only then goes on, once', async () => {
    const s = inSettings();
    const to = await mine();
    expect(s.seen).not.toContain('/v1/session/trust');
    comeBack(s, to);
    await screen.findByRole('dialog');
    expect(screen.queryByRole('dialog', { name: OWN })).toBeNull();
    expect(s.short).toBe(false);
    press('Cancel');
    for (const path of ['/apps', '/settings/lock'])
      act(() => {
        history.pushState(null, '', path);
        dispatchEvent(new PopStateEvent('popstate'));
      });
    await screen.findByRole('button', { name: 'Turn on Lock' });
    expect(onLock()).toBeNull();
    cleanup();
    load('/settings/lock');
    await screen.findByRole('button', { name: 'Turn on Lock' });
    expect(onLock()).toBeNull();
  });

  it('goes on where another tab trusted the browser meanwhile', async () => {
    const s = inSettings();
    const to = await mine();
    s.short = false;
    comeBack(s, to);
    await screen.findByRole('dialog');
    expect(screen.queryByRole('dialog', { name: OWN })).toBeNull();
  });

  it('a Trust that fails is said, and Lock goes no further, also once a second one is heard', async () => {
    const s = inSettings();
    const to = await mine();
    s.trustFails = 1;
    comeBack(s, to);
    await screen.findByText("This browser couldn't be trusted. Try again.");
    expect(onLock()).toBeNull();
    expect(s.short).toBe(true);
    comeBack(s, pressTrust());
    await screen.findByRole('button', { name: 'Turn on Lock' });
    expect(onLock()).toBeNull();
  });

  it('a Trust that fails, and then Not now: Lock goes no further', async () => {
    const s = inSettings();
    const to = await mine();
    s.trustFails = 1;
    comeBack(s, to);
    await screen.findByText("This browser couldn't be trusted. Try again.");
    press('Not now');
    await screen.findByRole('button', { name: 'Turn on Lock' });
    expect(onLock()).toBeNull();
    expect(s.short).toBe(true);
  });

  it('a press given up is not made good by signing in for something else', async () => {
    const s = inSettings();
    const to = await mine();
    comeBack(s, '/settings/lock');
    await screen.findByRole('button', { name: 'Turn on Lock' });
    cleanup();
    comeBack(s, to);
    await screen.findByRole('button', { name: 'Trust this browser' });
    expect(onLock()).toBeNull();
    expect(s.seen).not.toContain('/v1/session/trust');
    expect(s.short).toBe(true);
  });

  it.each([true, false])('nor in another sign-in, short: %s', async (short) => {
    inSettings();
    const to = await mine();
    const other = server({ short });
    comeBack(other, to);
    await screen.findByRole('button', { name: 'Turn on Lock' });
    expect(onLock()).toBeNull();
    expect(other.seen).not.toContain('/v1/session/trust');
  });

  it('is a later word than a Not now still to be heard', async () => {
    const s = inSettings();
    const to = await mine();
    sessionStorage.setItem('lem.trust-no.v1', JSON.stringify({ session: s.id, steppedUp: true }));
    comeBack(s, to);
    await screen.findByRole('dialog');
    expect(screen.queryByRole('dialog', { name: OWN })).toBeNull();
    expect(owesNo(sessionStorage, { session_id: s.id, step_up_fresh: true })).toBe(false);
    expect(s.untrusts).toBe(0);
    expect(s.short).toBe(false);
  });
});

const WAITING = 'You stopped trusting this browser. Waiting for that to be confirmed.';

describe('a browser that is not trusted', () => {
  it('turns off the notifications an earlier sign-in had on', async () => {
    localStorage.setItem(notifyKey(USER), 'on');
    server();
    render(<App cfg={CFG} />);
    await inside();
    expect(localStorage.getItem(notifyKey(USER))).toBeNull();
  });

  it('Sign out leaves nothing of the account, says so, and names the provider it cannot sign out of', async () => {
    const s = server();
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
      server();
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
    const s = server({ endsIn: 1500 });
    render(<App cfg={CFG} />);
    await inside();
    const at = new Date(s.endsAt).toLocaleTimeString(undefined, { timeStyle: 'short' });
    await screen.findByText(`Signs out at ${at}`);
    s.out = true;
    await screen.findByText(`You were signed out at ${at}.`, {}, { timeout: 5000 });
    expect(location.pathname).toBe('/apps');
    const calls = s.seen.length;
    await new Promise((r) => setTimeout(r, 1500)); // wait-ok: proves an absence
    expect(s.seen.length).toBe(calls);
    expect(Object.keys(localStorage)).toEqual(['lem.lock-outs.v1']);
  }, 15_000);

  it('ended on a page where nothing asks for anything: it looks by itself', async () => {
    server({ endsIn: 1500 });
    render(<App cfg={CFG} />);
    await inside();
    const was = globalThis.fetch;
    vi.stubGlobal('fetch', async (i: RequestInfo | URL, init?: RequestInit) =>
      String(i).endsWith('/v1/me') ? problem(401, 'unauthenticated') : was(i, init),
    );
    await screen.findByText(/^You were signed out at /, {}, { timeout: 5000 });
  }, 15_000);

  it('has the last screens of terminals to turn off, on until then, and only while it is trusted', async () => {
    server({ short: false });
    load('/settings/security');
    const stop = await onItsRow('Stop trusting');
    const label = 'Show the last screen after a refresh';
    const sw = screen.getByRole('switch', { name: label });
    expect(sw.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(sw);
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(keepsScreens()).toBe(false);
    fireEvent.click(stop);
    expect(screen.queryByRole('switch', { name: label })).toBeNull();
  });

  it('has none to turn off in a sign-in from before trust was asked for, which keeps none', async () => {
    server({ short: false, asked: false });
    load('/settings/security');
    await onItsRow('Stop trusting');
    expect(screen.queryByRole('switch', { name: 'Show the last screen after a refresh' })).toBeNull();
  });

  it('Stop trusting counts from the press, though the control plane never answers', async () => {
    const s = server({ short: false });
    load('/settings/security');
    const stop = await onItsRow('Stop trusting');
    vi.stubGlobal('fetch', () => new Promise(() => {}));
    fireEvent.click(stop);
    expect(trustNow(USER, { is: 'trusted', session: s.id, asked: 0 }).is).toBe('short');
    expect(untrustedUser(localStorage)).toBe(USER);
    expect(screen.queryByText('You trust this browser.')).toBeNull();
    expect(screen.getByText(WAITING)).toBeTruthy();
  });

  it('Stop trusting is not undone by an answer asked for before the press', async () => {
    const s = server({ short: false });
    load('/settings/security');
    const stop = await onItsRow('Stop trusting');
    const was = globalThis.fetch;
    let asked = 0;
    let answer = () => {};
    vi.stubGlobal('fetch', async (i: RequestInfo | URL, init?: RequestInit) => {
      if (!String(i).endsWith('/v1/me')) return was(i, init);
      if (asked++ > 0) return new Promise(() => {});
      const said = await was(i, init);
      await new Promise<void>((r) => (answer = r));
      return said;
    });
    const looks = s.seen.length;
    const other = new BroadcastChannel(SESSION_CHANNEL);
    other.postMessage('trust');
    await waitFor(() => expect(s.seen.length).toBeGreaterThan(looks));
    const soon = Date.now();
    await waitFor(() => expect(Date.now()).toBeGreaterThan(soon));
    fireEvent.click(stop);
    await waitFor(() => expect(asked).toBe(2));
    expect(localStorage.getItem('lem.untrust.v1')).toBeNull();
    await act(async () => answer());
    await act(() => new Promise((r) => setTimeout(r, 50))); // wait-ok: proves an absence
    expect(trustNow(USER, { is: 'trusted', session: s.id, asked: 0 }).is).toBe('short');
    expect(screen.queryByText('You trust this browser.')).toBeNull();
    other.close();
  });

  it('Stop trusting ends the unlock itself, before anything goes by the press', async () => {
    const s = server({ short: false });
    const ends = vi
      .spyOn(LockKeeper.prototype, 'endPass')
      .mockImplementation(() => void was.push(trustNow(USER, { is: 'trusted', session: s.id, asked: 0 }).is));
    const was: string[] = [];
    load('/settings/security');
    fireEvent.click(await onItsRow('Stop trusting'));
    expect(was).toEqual(['trusted']);
    ends.mockRestore();
  });

  it('Stop trusting that did not get through is sent again until it does', async () => {
    const s = server({ short: false });
    load('/settings/security');
    const stop = await onItsRow('Stop trusting');
    spoil('/v1/session/untrust', problem(503, 'unavailable'));
    fireEvent.click(stop);
    expect(screen.getByText(WAITING)).toBeTruthy();
    await screen.findByText(/^You're signed in here until /, {}, { timeout: 5000 });
    expect(s.untrusts).toBe(1);
    expect(localStorage.getItem('lem.untrust.v1')).toBeNull();
  });

  it('Stop trusting that did not get through is sent by the next page, which goes by it meanwhile', async () => {
    const s = server({ short: false });
    load('/settings/security');
    const stop = await onItsRow('Stop trusting');
    const was = globalThis.fetch;
    vi.stubGlobal('fetch', () => new Promise(() => {}));
    fireEvent.click(stop);
    cleanup();
    let release = () => {};
    vi.stubGlobal('fetch', async (i: RequestInfo | URL, init?: RequestInit) => {
      if (String(i).endsWith('/v1/session/untrust')) await new Promise<void>((r) => (release = r));
      return was(i, init);
    });
    load('/settings/security');
    await screen.findByText(WAITING);
    await screen.findByText('This session');
    expect(screen.queryByText('Trusted')).toBeNull();
    expect(trustNow(USER, { is: 'trusted', session: s.id, asked: 0 }).is).toBe('short');
    release();
    await screen.findByText(/^You're signed in here until /);
    expect(s.untrusts).toBe(1);
  });

  it('a press owed in another sign-in is not sent in this one', async () => {
    oweUntrust('sd_another');
    const s = server({ short: false });
    load('/settings/security');
    await screen.findByText('You trust this browser.');
    expect(s.untrusts).toBe(0);
  });

  it('loaded with an answer from before a press that was heard since, it asks again by itself', async () => {
    const s = server({ short: false });
    const was = globalThis.fetch;
    vi.stubGlobal('fetch', async (i: RequestInfo | URL, init?: RequestInit) => {
      if (!String(i).endsWith('/v1/me')) return was(i, init);
      vi.stubGlobal('fetch', was);
      const said = await was(i, init);
      const soon = Date.now();
      await waitFor(() => expect(Date.now()).toBeGreaterThan(soon));
      noteTrust(USER, { is: 'short', session: s.id, asked: Date.now(), endsAt: Math.floor(s.endsAt / 1000) });
      s.short = true;
      return said;
    });
    load('/settings/security');
    await screen.findByText(/^You're signed in here until /);
    expect(s.untrusts).toBe(0);
  });

  it('Stop trusting while the page is already looking: what it says is of after the press', async () => {
    server({ short: false });
    load('/settings/security');
    const stop = await onItsRow('Stop trusting');
    const was = globalThis.fetch;
    let late = () => {};
    vi.stubGlobal('fetch', async (i: RequestInfo | URL, init?: RequestInit) => {
      if (!String(i).endsWith('/v1/me')) return was(i, init);
      vi.stubGlobal('fetch', was);
      return new Promise((r) => (late = () => r(problem(503, 'unavailable'))));
    });
    const other = new BroadcastChannel(SESSION_CHANNEL);
    other.postMessage('trust');
    await waitFor(() => expect(globalThis.fetch).toBe(was));
    fireEvent.click(stop);
    await screen.findByText(/^You're signed in here until /);
    late();
    other.close();
  });

  it('Stop trusting here is told to the other tabs', async () => {
    server({ short: false });
    load('/settings/security');
    const stop = await onItsRow('Stop trusting');
    const other = new BroadcastChannel(SESSION_CHANNEL);
    const heard = vi.fn();
    other.onmessage = (e) => heard(e.data);
    fireEvent.click(stop);
    await waitFor(() => expect(heard).toHaveBeenCalledWith('trust'));
    other.close();
  });

  it('Stop trusting in another tab while this one waits for its first answer is not undone by that', async () => {
    const s = server({ short: false });
    const was = globalThis.fetch;
    let answer = () => {};
    vi.stubGlobal('fetch', async (i: RequestInfo | URL, init?: RequestInit) => {
      const said = await was(i, init);
      if (String(i).endsWith('/v1/me')) await new Promise<void>((r) => (answer = r));
      return said;
    });
    render(<App cfg={CFG} />);
    await waitFor(() => expect(s.seen).toContain('/v1/me'));
    const soon = Date.now();
    await waitFor(() => expect(Date.now()).toBeGreaterThan(soon));
    noteTrust(USER, { is: 'short', session: s.id, asked: Date.now(), endsAt: Math.floor(s.endsAt / 1000) });
    markUntrusted(localStorage, USER);
    answer();
    await inside();
    expect(trustNow(USER, { is: 'trusted', session: s.id, asked: 0 }).is).toBe('short');
    expect(untrustedUser(localStorage)).toBe(USER);
  });

  it('Stop trusting in another tab is followed here, and the page stays up', async () => {
    const s = server({ short: false });
    history.replaceState(null, '', '/settings/security');
    render(<App cfg={CFG} />);
    await screen.findByText('You trust this browser.');
    await screen.findByText('Trusted');
    s.short = true;
    const other = new BroadcastChannel(SESSION_CHANNEL);
    other.postMessage('trust');
    await screen.findByText(/^You're signed in here until /);
    await waitFor(() => expect(screen.queryByText('Trusted'), 'the sign-ins list').toBeNull());
    other.close();
  });
});

describe('the look at whether the sign-in is over', { timeout: 15_000 }, () => {
  const ME = '/v1/me';
  const shownAgain = () => act(() => void document.dispatchEvent(new Event('visibilitychange')));
  const looks = (s: { seen: string[] }) => s.seen.filter((p) => p === ME).length;
  const looked = (s: { seen: string[] }, n: number) => waitFor(() => expect(looks(s)).toBe(n));
  const tell = (what: string) => {
    const other = new BroadcastChannel(SESSION_CHANNEL);
    other.postMessage(what);
    other.close();
  };

  async function openPage({ short = true, endsIn = 12 * HOUR } = {}) {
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
    const s = server({ short, endsIn });
    // Not on a whole second, as the control plane's hardly ever is.
    s.endsAt = Math.floor(s.endsAt / 1000) * 1000 + 999;
    render(<App cfg={CFG} />);
    await inside();
    // Asked for by the effect after the one that starts the clock.
    if (short) await waitFor(() => expect(s.seen).toContain('/v1/sessions'));
    return { s, ends, close: (code: number) => act(() => closed.forEach((fn) => fn(code, false))) };
  }
  const signedOut = () => screen.findByRole('link', { name: 'Sign in with Google' }, { timeout: 5000 });
  // Over, and the look alone can tell: nothing else that is asked for is refused.
  const overUnseen = () => {
    const was = globalThis.fetch;
    vi.stubGlobal('fetch', async (i: RequestInfo | URL, init?: RequestInit) =>
      String(i).endsWith(ME) ? problem(401, 'unauthenticated') : was(i, init),
    );
  };
  const over = (s: { out: boolean }) => void (s.out = true);
  const askForSomething = () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + HOUR);
    act(() => void window.dispatchEvent(new Event('focus')));
  };

  it.each([
    ['the page is shown again', overUnseen, () => shownAgain()],
    [
      'the control plane closes the socket',
      overUnseen,
      (p: { close: (code: number) => void }) => p.close(SESSION_ENDED),
    ],
    ['a request is refused', over, () => askForSomething()],
  ])('as %s: it is over, and the page ends with it', async (_, ends, happens) => {
    const p = await openPage();
    ends(p.s);
    for (const end of p.ends) expect(end).not.toHaveBeenCalled();
    happens(p);
    await signedOut();
    for (const end of p.ends) expect(end).toHaveBeenCalled();
    expect(Object.keys(localStorage)).toEqual(['lem.lock-outs.v1']);
  });

  it('finds a session that is still there, and the page stays', async () => {
    const { s, ends, close } = await openPage();
    const before = looks(s);
    shownAgain();
    await looked(s, before + 1);
    close(SESSION_ENDED);
    await looked(s, before + 2);
    // A page that ended looks no more.
    tell('trust');
    await looked(s, before + 3);
    for (const end of ends) expect(end).not.toHaveBeenCalled();
    await inside();
  });

  it('is not taken by any other close, nor in a trusted browser as the page is shown again', async () => {
    const { s, close } = await openPage({ short: false });
    const before = looks(s);
    close(1006);
    shownAgain();
    // One that is asked for, after which any other would have been seen.
    tell('trust');
    await waitFor(() => expect(looks(s)).toBeGreaterThan(before));
    expect(looks(s)).toBe(before + 1);
  });

  it('sets off no other by its own refusal', async () => {
    const { s, close } = await openPage({ short: false });
    const before = looks(s);
    s.out = true;
    close(SESSION_ENDED);
    await signedOut();
    expect(looks(s)).toBe(before + 1);
  });

  it('that fails ends nothing', async () => {
    const { s, ends } = await openPage();
    const before = looks(s);
    spoil(ME, null, true);
    shownAgain();
    await looked(s, before + 1);
    shownAgain();
    await looked(s, before + 2);
    for (const end of ends) expect(end).not.toHaveBeenCalled();
    await inside();
    s.out = true;
    shownAgain();
    await signedOut();
  });

  it('is taken again where the session ends while an answer from before is still on its way', async () => {
    const { s, close } = await openPage();
    const was = globalThis.fetch;
    const before = await was(ME);
    vi.stubGlobal('fetch', async (i: RequestInfo | URL, init?: RequestInit) => {
      if (!String(i).endsWith(ME)) return was(i, init);
      vi.stubGlobal('fetch', was);
      return new Promise<Response>((r) => setTimeout(() => r(before), 100));
    });
    shownAgain();
    s.out = true;
    close(SESSION_ENDED);
    await signedOut();
  });

  it('is taken a second after the end, to the millisecond that the control plane named', async () => {
    const { s } = await openPage({ endsIn: 2000 });
    const before = looks(s);
    await waitFor(() => expect(looks(s)).toBe(before + 1), { timeout: 6000, interval: 10 });
    expect(Date.now()).toBeGreaterThan(s.endsAt + 900);
  });

  it('is taken by one clock, which moves with the end', async () => {
    const { s } = await openPage();
    const before = looks(s);
    s.endsAt = Date.now() + 1500;
    tell('trust');
    await looked(s, before + 1);
    await screen.findByText(/^Signs out at /);
    await waitFor(() => expect(looks(s)).toBe(before + 2), { timeout: 6000 });
    expect(Date.now()).toBeGreaterThan(s.endsAt + 900);
    shownAgain();
    tell('trust');
    await waitFor(() => expect(looks(s)).toBeGreaterThanOrEqual(before + 4));
    expect(looks(s)).toBe(before + 4);
  });

  it('is taken by no clock once the browser is trusted', async () => {
    history.replaceState(null, '', '/settings/security');
    const { s } = await openPage();
    const before = looks(s);
    s.short = false;
    tell('trust');
    await screen.findByText('You trust this browser.');
    shownAgain();
    tell('trust');
    await waitFor(() => expect(looks(s)).toBeGreaterThanOrEqual(before + 2));
    expect(looks(s)).toBe(before + 2);
  });

  it.each([
    [-1, false],
    [0, true],
  ])('another tab signs out %i ms from the end: the limit is given as the reason: %s', async (ms, said) => {
    const { s } = await openPage();
    vi.spyOn(Date, 'now').mockReturnValue(s.endsAt + ms);
    tell('signout');
    await signedOut();
    expect(screen.queryByText(/^You were signed out at /) !== null).toBe(said);
    // A tab that found the end out too tells the others.
    const after = new BroadcastChannel(SESSION_CHANNEL);
    const heard = vi.fn();
    after.onmessage = heard;
    tell('signout');
    await waitFor(() => expect(heard).toHaveBeenCalled());
    after.close();
    expect(screen.queryByText(/^You were signed out at /) !== null).toBe(said);
  });
});

describe('what another user left in a browser they did not trust', () => {
  it('goes, but for the list of apps still to be cleared', async () => {
    markUntrusted(localStorage, OTHER);
    localStorage.setItem('lem.look.v1', '{}');
    const app = { user_id: OTHER, core: 'a'.repeat(20) };
    recordOrigin(localStorage, app);
    server({ short: false });
    render(<App cfg={CFG} />);
    // No frame loads here, so clearing the app fails as it does where it takes too long.
    await screen.findAllByRole('button', { name: /^Account menu/ }, { timeout: 9000 });
    expect(localStorage.getItem('lem.look.v1')).toBeNull();
    expect(pendingClears(localStorage)).toEqual([app]);
  }, 15_000);
});

describe('push notifications an earlier sign-in turned on', () => {
  const deps = pushEnv.deps;
  afterEach(() => {
    forgetPush();
    pushEnv.deps = deps;
  });

  async function subscribed() {
    forgetPush();
    let sub: PushSubscriptionLike | null = null;
    let key: PushKey | null = null;
    const given: string[] = [];
    const ended: string[] = [];
    const d: PushDeps = {
      manager: {
        getSubscription: async () => sub,
        subscribe: async (o) => {
          sub = {
            endpoint: 'https://web.push.apple.com/1',
            options: { applicationServerKey: o.applicationServerKey.slice().buffer },
            getKey: (name) => new Uint8Array(name === 'auth' ? 16 : 65).fill(4).buffer,
            unsubscribe: async () => {
              sub = null;
              return true;
            },
          };
          return sub;
        },
      },
      notification: { permission: 'granted', requestPermission: async () => 'granted' },
      subtle: crypto.subtle,
      store: {
        get: async () => key,
        put: async (k) => void (key = k),
        clear: async () => void (key = null),
      },
      standalone: undefined,
      give: (p) => void given.push(p.endpoint),
      end: (e) => void ended.push(e),
      nudge: () => {},
      onNudge: () => {},
    };
    expect(await new Pusher(USER, d).turnOn()).toBe('on');
    given.length = 0;
    pushEnv.deps = () => d;
    return { given, ended, kept: () => sub !== null || key !== null };
  }

  it('are handed to the terminals where the browser is trusted', async () => {
    const push = await subscribed();
    server({ short: false });
    render(<App cfg={CFG} />);
    await inside();
    await waitFor(() => expect(push.given).toEqual(['https://web.push.apple.com/1']));
    expect(push.kept()).toBe(true);
  });

  it('are ended, and handed to nobody, where it is not', async () => {
    const push = await subscribed();
    server();
    render(<App cfg={CFG} />);
    await inside();
    await waitFor(() => expect(push.kept()).toBe(false));
    expect(push.given).toEqual([]);
  });

  it('are ended, and the machines told, as the person stops trusting it', async () => {
    const push = await subscribed();
    server({ short: false });
    history.replaceState(null, '', '/settings/security');
    render(<App cfg={CFG} />);
    await waitFor(() => expect(push.given).toHaveLength(1));
    fireEvent.click(await onItsRow('Stop trusting'));
    await screen.findByText(/^You're signed in here until /);
    await waitFor(() => expect(push.kept()).toBe(false));
    expect(push.ended).toEqual(['https://web.push.apple.com/1']);
  });
});
