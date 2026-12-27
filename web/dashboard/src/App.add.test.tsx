// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { captureAddLink } from './lib/add-link';
import type { DashboardConfig } from './lib/config';
import { leavePage } from './lib/sharing';
import { ENROL_TEXT } from './machine/link';
import { SESSION_CHANNEL } from './session/signout';
import { FakeIdb } from './test-idb';
import { fromHex, must, sealedVectors } from './test-machine';

const CFG: DashboardConfig = {
  cpOrigin: 'https://app.lem.test',
  originSuffix: '.apps.lem.test',
  originPort: '',
  build: 'test',
  providers: [{ slug: 'google', name: 'Google', mark: 'google' }],
  installCommand: null,
  site: null,
  staging: false,
};
const L = sealedVectors.link;
const E = L.shown;
const LINK = `/add#k=${must(E.link).split('#k=')[1] ?? ''}`;
const RID = encodeBase64Url(fromHex(L.rid_hex));
const MINUTE = 60_000;
const NOT_SIGNED_IN = 'You did not sign in. Nothing was added.';

const json = (v: object, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
const problem = (status: number, code: string) =>
  json({ type: 'about:blank', title: code, status, code }, status);

// The control plane's side: a session, how long ago it signed in, and a machine's own link.
function server({ fresh = false } = {}) {
  const s = { session: `sd_${'A'.repeat(20)}`, user: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U1', fresh, claims: 0 };
  const link = `/v1/links/${RID}`;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input instanceof Request ? input.url : input), CFG.cpOrigin).pathname;
      switch (path) {
        case '/v1/me':
          return json({
            user: { id: s.user, issuer: 'https://id.example', name: 'Ada' },
            tenant: { id: 't_01JDX5Q0Z8K3M4N5P6R7S8T9U1', name: 'Ada' },
            step_up_fresh: s.fresh,
            cp_origin: CFG.cpOrigin,
            session_id: s.session,
          });
        case '/v1/machines':
          return json({ machines: [] });
        case link:
          return json({
            kind: 'machine',
            keys: encodeBase64Url(fromHex(L.keys_hex)),
            mac: encodeBase64Url(fromHex(E.hello_mac_hex)),
            sealed: encodeBase64Url(fromHex(E.hello_sealed_hex)),
          });
        case `${link}/claim`:
          if (!s.fresh) return problem(401, 'reauth_required');
          s.claims++;
          return json({ machine_id: 'm_01JZ0000000000000000000000', key_version: 1, alias: 'build-box' });
        case `${link}/reply`:
          return new Response(null, { status: 204 });
        default:
          return problem(404, 'not_found');
      }
    }),
  );
  return s;
}

let left: string[] = [];
// Where the control plane goes back to from the trip the page last left for.
const returnTo = () => new URL(must(left.at(-1)), CFG.cpOrigin).searchParams.get('return_to') ?? '';

// As main.tsx: what the address holds is moved into the tab before anything runs.
function keepLink(address = LINK) {
  history.replaceState(null, '', address);
  captureAddLink(location, history, sessionStorage);
}
function load(address: string) {
  cleanup();
  keepLink(address);
  render(<App cfg={CFG} />);
}
const button = (name: string) => screen.findByRole('button', { name });
const added = () => screen.findByRole('heading', { name: 'Added build-box' });

// The one press, in a sign-in too old for it: the page has left for the provider.
async function press(s = server()) {
  load(LINK);
  fireEvent.click(await button('Sign in and add'));
  expect(left).toHaveLength(1);
  return s;
}
async function nothingAdded(s: { claims: number }, name = 'Add') {
  await button(name);
  await act(() => new Promise((r) => setTimeout(r, 50))); // wait-ok: proves an absence: nothing claims on its own
  expect(s.claims).toBe(0);
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  left = [];
  vi.spyOn(leavePage, 'to').mockImplementation((url) => void left.push(url));
  vi.stubGlobal(
    'WebSocket',
    class extends EventTarget {
      send() {}
      close() {}
    },
  );
  vi.stubGlobal('indexedDB', new FakeIdb().asFactory());
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
});

describe('one press on Add', () => {
  it('adds the machine across a sign-in, with no second press', async () => {
    const s = await press();
    expect((await button('Adding…')).hasAttribute('disabled')).toBe(true);
    expect(s.claims).toBe(0);
    s.fresh = true;
    load(returnTo());
    await added();
    expect(s.claims).toBe(1);
    expect(location.pathname + location.search).toBe('/add');
  });

  it('adds it where the sign-in grew too old while the page was open', async () => {
    const s = server({ fresh: true });
    load(LINK);
    const add = await button('Add');
    s.fresh = false;
    fireEvent.click(add);
    await waitFor(() => expect(left).toHaveLength(1));
    expect((await button('Adding…')).hasAttribute('disabled')).toBe(true);
    s.fresh = true;
    load(returnTo());
    await added();
    expect(s.claims).toBe(1);
  });

  it.each([
    ['by the page the provider sent them to', () => returnTo()],
    ['by Back', () => '/add'],
  ])('given up at the provider, back %s: says so, and adds nothing', async (_, address) => {
    const s = await press();
    load(address());
    expect((await screen.findByText(NOT_SIGNED_IN)).closest('[role=status]')).not.toBeNull();
    await nothingAdded(s, 'Sign in and add');
    fireEvent.click(await button('Sign in and add'));
    expect(screen.queryByText(NOT_SIGNED_IN)).toBeNull();
    expect(left).toHaveLength(2);
  });

  it('given up at the provider, the page brought back as it was: says so, and can be pressed again', async () => {
    const s = await press();
    const trip = returnTo();
    act(() => void window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await screen.findByText(NOT_SIGNED_IN);
    await nothingAdded(s, 'Sign in and add');
    s.fresh = true;
    load(trip);
    expect(location.pathname, 'the trip was taken').toBe('/settings/security');
    load('/add');
    await nothingAdded(s);
  });

  it('refused again after the sign-in: goes round no second time', async () => {
    const s = await press();
    s.fresh = true;
    const me = globalThis.fetch;
    vi.stubGlobal('fetch', async (i: RequestInfo | URL, init?: RequestInit) =>
      String(i).endsWith('/claim') ? problem(401, 'reauth_required') : me(i, init),
    );
    load(returnTo());
    await screen.findByText(ENROL_TEXT.failed);
    expect(left).toHaveLength(1);
    expect(s.claims).toBe(0);
  });
});

describe('a press on Add adds nothing', () => {
  it('a second time', async () => {
    const s = await press();
    s.fresh = true;
    const trip = returnTo();
    load(trip);
    await added();
    s.claims = 0;
    keepLink();
    load(trip);
    expect(location.pathname, 'the trip was taken').toBe('/settings/security');
    load('/add');
    await nothingAdded(s);
  });

  it('for another link opened in this tab meanwhile', async () => {
    const s = await press();
    const trip = returnTo();
    const kept = must(sessionStorage.getItem('lem.step-up.v1'));
    sessionStorage.setItem('lem.step-up.v1', kept.replace(RID, encodeBase64Url(new Uint8Array(16))));
    s.fresh = true;
    load(trip);
    await nothingAdded(s);
  });

  it.each([
    ['another session of the same account', {}],
    ["another account's session", { user: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ' }],
  ])('in %s', async (_, other) => {
    const s = await press();
    Object.assign(s, { session: `sd_${'B'.repeat(20)}`, fresh: true }, other);
    load(returnTo());
    await nothingAdded(s);
  });

  it('after the link it was for is over', async () => {
    const s = await press();
    s.fresh = true;
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 10 * MINUTE);
    load(returnTo());
    await nothingAdded(s);
  });

  it.each(['/add?back=1', '/add?add=1', `/add?back=${'0'.repeat(8)}-0000-4000-8000-000000000000`, LINK])(
    'that nobody made: %s',
    async (address) => {
      const s = server({ fresh: true });
      load(LINK);
      await button('Add');
      load(address);
      await nothingAdded(s);
    },
  );

  it.each(['/add', '/add?back=1'])('by %s, which is not where the sign-in goes back to', async (address) => {
    const s = await press();
    s.fresh = true;
    load(address);
    await nothingAdded(s);
  });

  it('once the person signed out', async () => {
    const s = await press();
    const trip = returnTo();
    const channel = new BroadcastChannel(SESSION_CHANNEL);
    channel.postMessage('signout');
    await screen.findByRole('heading', { name: 'Sign in to add your machine' });
    channel.close();
    s.fresh = true;
    keepLink();
    load(trip);
    expect(location.pathname, 'the trip was taken').toBe('/settings/security');
    load('/add');
    await nothingAdded(s);
  });
});
