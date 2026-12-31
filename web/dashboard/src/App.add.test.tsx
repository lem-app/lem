// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { decodeBase64Url, encodeBase64Url, encodeStr16 } from '@lem/runtime/lem-protocol.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { captureAddLink } from './lib/add-link';
import { ARM_MS, NOT_READY } from './lib/arming';
import type { DashboardConfig } from './lib/config';
import { navigate } from './lib/router';
import { leavePage } from './lib/sharing';
import { ascii, concat, sha256 } from './machine/codec';
import { ENROL_TEXT, linkKeys, seal, STARTING_MS } from './machine/link';
import { pressAdd, pressOnLine } from './session/add-press';
import { SESSION_CHANNEL } from './session/signout';
import type { Trip } from './session/step-up';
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
const NEW = 'm_01JZ0000000000000000000000';
const MINUTE = 60_000;
const NOT_SIGNED_IN = 'You did not sign in. Nothing was added.';

const json = (v: object, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
const problem = (status: number, code: string) =>
  json({ type: 'about:blank', title: code, status, code }, status);

// The control plane's side: a session, how long ago it signed in, and a machine's own link.
function server({ fresh = false, lock = false } = {}) {
  const s = {
    // The rid of each install line, and what the machine that ran one says.
    lines: [] as string[],
    said: null as object | null,
    claimed: '',
    revoked: [] as string[],
    session: `sd_${'A'.repeat(20)}`,
    user: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U1',
    fresh,
    claims: 0,
    name: '',
    machines: [] as object[],
    down: false,
    replied: false,
    confirms: true,
  };
  const link = `/v1/links/${RID}`;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const at = new URL(String(input instanceof Request ? input.url : input), CFG.cpOrigin).pathname;
      const line = s.lines.find((rid) => at.startsWith(`/v1/links/${rid}`));
      if (at === `/v1/links/${line}` && init?.method !== 'POST')
        return s.said === null ? new Response(null, { status: 204 }) : json(s.said);
      const revokes = /^\/v1\/machines\/([^/]+)\/revoke$/.exec(at)?.[1];
      if (revokes !== undefined) {
        if (!s.fresh) return problem(401, 'reauth_required');
        s.revoked.push(revokes);
        s.machines = s.machines.filter((m) => (m as { machine_id: string }).machine_id !== revokes);
        return new Response(null, { status: 204 });
      }
      const path = line === undefined ? at : at.replace(line, RID);
      if (path === `${link}/claim`) s.claimed = line ?? RID;
      switch (path) {
        case '/v1/me':
          return json({
            user: { id: s.user, issuer: 'https://id.example', name: 'Ada' },
            tenant: { id: 't_01JDX5Q0Z8K3M4N5P6R7S8T9U1', name: 'Ada' },
            step_up_fresh: s.fresh,
            cp_origin: CFG.cpOrigin,
            session_id: s.session,
            lock,
          });
        case '/v1/links':
          s.lines.push((JSON.parse(String(init?.body)) as { rid: string }).rid);
          return new Response(null, { status: 204 });
        case '/v1/machines':
          return s.down ? problem(503, 'unavailable') : json({ machines: s.machines });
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
          s.name = (JSON.parse(String(init?.body)) as { alias: string }).alias;
          return json({ machine_id: NEW, key_version: 1, alias: s.name });
        case `${link}/reply`:
          if (s.replied) return problem(409, 'conflict');
          s.replied = true;
          if (s.confirms)
            s.machines.push({
              machine_id: NEW,
              alias: s.name,
              status: 'active',
              online: true,
              key_version: 1,
            });
          return new Response(null, { status: 204 });
        default:
          return problem(404, 'not_found');
      }
    }),
  );
  return s;
}

// Holds the answers to a path until what it returns is called.
function hold(path: string) {
  const all = globalThis.fetch;
  let go = () => {};
  const gone = new Promise<void>((r) => (go = r));
  vi.stubGlobal('fetch', async (i: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(i), CFG.cpOrigin).pathname === path) await gone;
    return all(i, init);
  });
  return () => go();
}
const OTHER = {
  machine_id: 'm_01JY0000000000000000000000',
  alias: 'build-box',
  status: 'active',
  online: true,
  key_version: 1,
};
const nameField = () => screen.getByLabelText<HTMLInputElement>('Name');

let left: string[] = [];
// Where the control plane goes back to from the trip the page last left for.
const returnTo = () => new URL(must(left.at(-1)), CFG.cpOrigin).searchParams.get('return_to') ?? '';
// Where the page of a step-up that did not succeed leads: the control plane leaves the query out of it.
const gaveUpTo = () => returnTo().split('?')[0] ?? '';

// As main.tsx: what the address holds is moved into the tab before anything runs.
function keepLink(address = LINK) {
  history.replaceState(null, '', address);
  captureAddLink(location, history, sessionStorage);
}
function load(address: string) {
  // A page that is left is not taken down first, as cleanup() does: what the tab keeps stays.
  const kept = Object.entries({ ...sessionStorage });
  cleanup();
  for (const [k, v] of kept) sessionStorage.setItem(k, v as string);
  keepLink(address);
  render(<App cfg={CFG} />);
}
const button = (name: string) => screen.findByRole('button', { name });
const added = () => screen.findByRole('heading', { name: 'Added build-box' });

async function pressButton(name: string) {
  const b = await button(name);
  await act(() => vi.advanceTimersByTimeAsync(ARM_MS));
  fireEvent.pointerDown(b);
  fireEvent.click(b, { detail: 1 });
}

// The one press, in a sign-in too old for it: the page has left for the provider.
async function press(s = server()) {
  load(LINK);
  await pressButton('Sign in and add');
  expect(left).toHaveLength(1);
  return s;
}
async function nothingAdded(s: { claims: number }, name = 'Add') {
  await button(name);
  await act(() => new Promise((r) => setTimeout(r, 50))); // wait-ok: proves an absence: nothing claims on its own
  expect(s.claims).toBe(0);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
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
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
});

describe('a card that came up under a click or a keyboard in use', () => {
  const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const card = async () => {
    const s = server({ fresh: true });
    load(LINK);
    await screen.findByLabelText('Name');
    return s;
  };
  // As a browser: Enter in the field clicks the form's button.
  const enter = (repeat = false) => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Enter', repeat });
    if (document.activeElement === nameField())
      fireEvent.click(screen.getByRole('button', { name: /^(Add|Not ready yet)$/ }), { detail: 0 });
  };
  const type = async (forMs: number) => {
    for (let t = 0; t < forMs; t += 100) {
      fireEvent.keyDown(nameField(), { key: 'x' });
      fireEvent.change(nameField(), { target: { value: 'x'.repeat(1 + t / 100) } });
      await wait(100);
    }
  };

  it('a click that fell in the name, typing with no pause, Enter: adds nothing', async () => {
    const s = await card();
    fireEvent.pointerDown(nameField());
    nameField().focus();
    await type(2 * ARM_MS);
    enter();
    await wait(300);
    expect(s.claims).toBe(0);
  });

  it('taps on the name with no pause, then one on Add: adds nothing', async () => {
    const s = await card();
    for (let t = 0; t < 2 * ARM_MS; t += 200) {
      fireEvent.pointerDown(nameField());
      await wait(200);
    }
    const add = screen.getByRole('button', { name: 'Add' });
    fireEvent.pointerDown(add);
    fireEvent.click(add, { detail: 1 });
    await wait(300);
    expect(s.claims).toBe(0);
  });

  it('Enter with the focus nowhere, within the wait, or held down: adds nothing', async () => {
    const s = await card();
    enter();
    nameField().focus();
    await wait(ARM_MS - 500);
    enter();
    await wait(2 * ARM_MS);
    enter(true);
    await wait(300);
    expect(s.claims).toBe(0);
  });

  it('read, then typed, then Enter at once: adds it', async () => {
    const s = await card();
    await wait(ARM_MS);
    fireEvent.pointerDown(nameField());
    nameField().focus();
    await type(600);
    enter();
    await screen.findByRole('heading', { name: 'Added xxxxxx' });
    expect(s.claims).toBe(1);
  });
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

  it('keeps the name the person gave it, whether they signed in or gave up', async () => {
    const s = server();
    const nameIt = async (name: string) => {
      fireEvent.change(await screen.findByLabelText('Name'), { target: { value: name } });
      await pressButton('Sign in and add');
    };
    load(LINK);
    await nameIt(' Studio ');
    expect(left.join()).not.toContain('Studio');
    load(gaveUpTo());
    await screen.findByText(NOT_SIGNED_IN);
    expect(screen.getByLabelText<HTMLInputElement>('Name').value).toBe('Studio');
    await nameIt('Atelier');
    s.fresh = true;
    load(returnTo());
    await screen.findByRole('heading', { name: 'Added Atelier' });
    expect(s.name).toBe('Atelier');
  });

  it('back with a name another machine took meanwhile: stops at the card, and says so', async () => {
    const s = await press();
    s.fresh = true;
    s.machines = [OTHER];
    const list = hold('/v1/machines');
    load(returnTo());
    await waitFor(() => expect(nameField().value).toBe('build-box'));
    await nothingAdded(s, 'Adding…');
    await act(() => vi.advanceTimersByTimeAsync(ARM_MS));
    list();
    await screen.findByText('You already have a machine named build-box.');
    expect(nameField().value).toBe('build-box');
    fireEvent.change(nameField(), { target: { value: 'Studio' } });
    const add = screen.getByRole('button', { name: 'Add' });
    fireEvent.pointerDown(add);
    fireEvent.click(add, { detail: 1 });
    expect(screen.getByRole('button', { name: NOT_READY })).toBe(add);
    await act(() => vi.advanceTimersByTimeAsync(ARM_MS));
    expect(s.claims).toBe(0);
    await pressButton('Add');
    await screen.findByRole('heading', { name: 'Added Studio' });
    expect(s.claims).toBe(1);
  });

  it.each([
    ['back from the sign-in', true],
    ['with no sign-in to do', false],
  ])('%s, where the machines cannot be read: stops at the card, and says so', async (_, signsIn) => {
    const s = signsIn ? await press() : server({ fresh: true });
    s.fresh = true;
    s.down = true;
    load(signsIn ? returnTo() : LINK);
    if (!signsIn) await pressButton('Add');
    await screen.findByText(ENROL_TEXT.failed);
    await nothingAdded(s);
    s.down = false;
    await pressButton('Add');
    await added();
    expect(s.claims).toBe(1);
  });

  it('before the machines are read: waits for them, and adds it by the name that was shown or not at all', async () => {
    const s = server({ fresh: true });
    s.machines = [OTHER];
    const list = hold('/v1/machines');
    load(LINK);
    await pressButton('Add');
    await nothingAdded(s, 'Adding…');
    list();
    await screen.findByText('You already have a machine named build-box.');
    await nothingAdded(s);
  });

  it('adds it where the sign-in grew too old while the page was open', async () => {
    const s = server({ fresh: true });
    load(LINK);
    await button('Add');
    s.fresh = false;
    await pressButton('Add');
    await waitFor(() => expect(left).toHaveLength(1));
    expect((await button('Adding…')).hasAttribute('disabled')).toBe(true);
    s.fresh = true;
    load(returnTo());
    await added();
    expect(s.claims).toBe(1);
  });

  it.each([
    ['by the page the provider sent them to', () => gaveUpTo()],
    ['by Back', () => '/add'],
  ])('given up at the provider, back %s: says so, and adds nothing', async (_, address) => {
    const s = await press();
    load(address());
    expect((await screen.findByText(NOT_SIGNED_IN)).closest('[role=status]')).not.toBeNull();
    await nothingAdded(s, 'Sign in and add');
    expect(location.pathname).toBe('/add');
    await pressButton('Sign in and add');
    expect(screen.queryByText(NOT_SIGNED_IN)).toBeNull();
    expect(left).toHaveLength(2);
  });

  it('given up at the provider, though another tab signed in again meanwhile: adds nothing', async () => {
    const s = await press();
    s.fresh = true;
    load(gaveUpTo());
    await screen.findByText(NOT_SIGNED_IN);
    await nothingAdded(s);
  });

  it('back from a sign-in that is too old all the same: says so, and adds nothing', async () => {
    const s = await press();
    load(returnTo());
    await screen.findByText(NOT_SIGNED_IN);
    await nothingAdded(s, 'Sign in and add');
  });

  it.each([0, 2 * ARM_MS])('is not taken from a press begun as the card came up, after %d ms', async (ms) => {
    const s = server();
    const link = hold(`/v1/links/${RID}`);
    load(LINK);
    await screen.findByText('Reading the link…');
    await act(() => vi.advanceTimersByTimeAsync(ms));
    link();
    const add = await button('Sign in and add');
    fireEvent.pointerDown(add);
    fireEvent.click(add, { detail: 1 });
    expect(screen.getByRole('button', { name: NOT_READY })).toBe(add);
    expect(left).toHaveLength(0);
    await act(() => vi.advanceTimersByTimeAsync(ARM_MS));
    await pressButton('Sign in and add');
    expect(left).toHaveLength(1);
    expect(s.claims).toBe(0);
  });

  it('again, where the page was loaded again while the machine was being added: added, not refused', async () => {
    const s = server({ fresh: true });
    s.confirms = false;
    load(LINK);
    await pressButton('Add');
    await waitFor(() => expect(s.replied).toBe(true));
    load('/add');
    await pressButton('Add');
    await waitFor(() => expect(s.claims).toBe(2));
    await button('Adding…');
    s.machines = [{ ...OTHER, machine_id: NEW }];
    await added();
    expect(screen.queryByText(ENROL_TEXT.replyFailed)).toBeNull();
  });

  it('goes on signing in while the page is only shown for the first time', async () => {
    await press();
    act(() => void window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false })));
    await button('Adding…');
    expect(screen.queryByText(NOT_SIGNED_IN)).toBeNull();
  });

  it('a card brought back as it was, with no press on it, says nothing', async () => {
    server();
    load(LINK);
    await button('Sign in and add');
    act(() => void window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await act(() => new Promise((r) => setTimeout(r, 50))); // wait-ok: proves an absence: the card is not read again
    await button('Sign in and add');
    expect(screen.queryByText(NOT_SIGNED_IN)).toBeNull();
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
    await pressButton('Add');
    await waitFor(() => expect(left, 'a new press signs in again').toHaveLength(2));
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

  it('a second time, where the page is left before it was done and opened again', async () => {
    const s = await press();
    s.fresh = true;
    const all = globalThis.fetch;
    let answer = () => {};
    vi.stubGlobal('fetch', async (i: RequestInfo | URL, init?: RequestInit) => {
      if (String(i).endsWith(`/v1/links/${RID}`)) await new Promise<void>((r) => (answer = r));
      return all(i, init);
    });
    load(returnTo());
    await screen.findByText('Adding…');
    act(() => navigate('/machines'));
    await waitFor(() => expect(screen.queryByText('Adding…')).toBeNull());
    answer();
    vi.stubGlobal('fetch', all);
    act(() => navigate('/add'));
    await nothingAdded(s);
  });

  it('that was a press for something else', async () => {
    const s = await press();
    const kept = JSON.parse(must(sessionStorage.getItem('lem.step-up.v1'))) as Trip;
    sessionStorage.setItem('lem.step-up.v1', JSON.stringify({ ...kept, add: undefined, trust: s.session }));
    s.fresh = true;
    load(returnTo());
    await nothingAdded(s);
    expect(screen.queryByText(NOT_SIGNED_IN)).toBeNull();
  });

  it('made in the future', async () => {
    const s = await press();
    s.fresh = true;
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now - MINUTE);
    load(returnTo());
    await nothingAdded(s);
  });

  it('of a session the control plane gives no id', () => {
    expect(pressAdd(sessionStorage, {}, RID, 'build-box')).toBe(false);
    expect(sessionStorage.getItem('lem.step-up.v1')).toBeNull();
    expect(left).toHaveLength(0);
  });

  it('on a line, of a session the control plane gives no id', () => {
    const line = { rid: new Uint8Array(16), secret: new Uint8Array(16) };
    expect(pressOnLine(sessionStorage, {}, '/machines', line, 'build-box', OTHER.machine_id)).toBe(false);
    expect(sessionStorage.getItem('lem.step-up.v1')).toBeNull();
    expect(left).toHaveLength(0);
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
      expect(screen.queryByText(NOT_SIGNED_IN)).toBeNull();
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

describe('a press on Remove, on the question about Lock, in a sign-in too old for it', () => {
  const AWAY = { ...OTHER, alias: 'old-box', online: false, last_seen: 1 };
  const question = () => screen.findByRole('heading', { name: 'Is Lock on?' });
  const asksToRemove = () => screen.findByRole('alertdialog', { name: 'Remove old-box?' });
  const kept = () => JSON.stringify([{ ...sessionStorage }, { ...localStorage }]);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
  });

  async function addAgain() {
    await button('Add');
    vi.setSystemTime(Date.now() + STARTING_MS);
    await pressButton('Add');
    await question();
  }
  async function nameAndAdd() {
    fireEvent.change(await screen.findByLabelText('Name', undefined, { timeout: 4000 }), {
      target: { value: 'Studio' },
    });
    await addAgain();
  }
  async function pressRemove() {
    fireEvent.click(await button('Remove old-box'));
    fireEvent.click(within(await asksToRemove()).getByRole('button', { name: 'Remove' }));
  }
  const withLock = () => Object.assign(server({ fresh: true, lock: true }), { machines: [AWAY] });

  async function onLink() {
    const s = withLock();
    load(LINK);
    await nameAndAdd();
    s.fresh = false;
    await pressRemove();
    await waitFor(() => expect(left).toHaveLength(1));
    return s;
  }

  // The dialog's line, run on a machine.
  async function onLine() {
    const s = withLock();
    load('/machines');
    fireEvent.click(must((await screen.findAllByRole('button', { name: 'Add machine' }))[0]));
    const token = must(
      /lem1_([A-Za-z0-9_-]{43})/.exec((await screen.findByText(/lem1_/)).textContent ?? '')?.[1],
    );
    const both = decodeBase64Url(token);
    const [rid, secret] = [both.slice(0, 16), both.slice(16)];
    const k = await linkKeys(rid, secret);
    const keys = fromHex(L.keys_hex);
    const sealed = await seal(k, 'responder', rid, new TextEncoder().encode('{"hostname":"build-box"}'));
    const said = concat([
      ascii('lem-link-v1 responder'),
      rid,
      encodeStr16('machine'),
      keys,
      await sha256(sealed),
    ]);
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', k.mac, said));
    s.said = {
      kind: 'machine',
      keys: encodeBase64Url(keys),
      mac: encodeBase64Url(mac),
      sealed: encodeBase64Url(sealed),
    };
    await nameAndAdd();
    s.fresh = false;
    expect(kept()).not.toContain(encodeBase64Url(secret));
    await pressRemove();
    await waitFor(() => expect(left).toHaveLength(1));
    return { s, rid: encodeBase64Url(rid), secret: encodeBase64Url(secret) };
  }

  async function removesAndAdds(s: ReturnType<typeof server>) {
    const again = await asksToRemove();
    expect(screen.getByText('Is Lock on?')).toBeTruthy();
    expect(s.revoked, 'removed by the return alone').toEqual([]);
    expect(s.claims).toBe(0);
    fireEvent.click(within(again).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(s.claims).toBe(1));
    expect(s.revoked).toEqual([OTHER.machine_id]);
    expect(s.name).toBe('Studio');
  }

  it("on a machine's own link: back on the same question, asked again to remove it, and then the machine is added", async () => {
    const s = await onLink();
    s.fresh = true;
    load(returnTo());
    await removesAndAdds(s);
    expect(location.pathname).toBe('/add');
  });

  it('in the dialog: the same, with the line it had, whose secret is in no address and leaves the tab with the return', async () => {
    const { s, rid, secret } = await onLine();
    expect(left.join()).not.toContain(secret);
    expect(JSON.stringify({ ...localStorage })).not.toContain(secret);
    expect(sessionStorage.getItem('lem.step-up.v1')).toContain(secret);
    s.fresh = true;
    load(returnTo());
    await asksToRemove();
    expect(kept()).not.toContain(secret);
    await removesAndAdds(s);
    expect(s.claimed).toBe(rid);
    expect(s.lines).toEqual([rid]);
    expect(location.pathname + location.search).toBe('/machines');
  });

  it.each([
    ['by the page the provider sent them to', () => gaveUpTo()],
    ['by Back', () => '/machines'],
  ])(
    'in the dialog, given up at the provider, back %s: the line and the name are still there',
    async (_, to) => {
      const { s, rid, secret } = await onLine();
      load(to());
      await screen.findByText(NOT_SIGNED_IN);
      expect(nameField().value).toBe('Studio');
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(kept()).not.toContain(secret);
      expect(s.lines).toEqual([rid]);
      expect(s.claims).toBe(0);
      s.fresh = true;
      await addAgain();
      expect(screen.queryByRole('alertdialog')).toBeNull();
    },
  );

  it("on a machine's own link, the page brought back as it was: the question is there, and the press is forgotten", async () => {
    await onLink();
    expect(sessionStorage.getItem('lem.step-up.v1')).not.toBeNull();
    act(() => void window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await question();
    expect(sessionStorage.getItem('lem.step-up.v1')).toBeNull();
  });

  it("on a machine's own link, where the add is then refused: the next one asks for no removal", async () => {
    const s = await onLink();
    Object.assign(s, { fresh: true, machines: [] });
    const all = globalThis.fetch;
    vi.stubGlobal('fetch', async (i: RequestInfo | URL, init?: RequestInit) =>
      String(i).endsWith('/claim') ? problem(401, 'reauth_required') : all(i, init),
    );
    load(returnTo());
    await screen.findByText(ENROL_TEXT.failed);
    s.machines = [AWAY];
    await addAgain();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  // The page did not leave: the person stopped it, and gave the removal up.
  async function stopped() {
    const it = await onLine();
    fireEvent.click(within(await asksToRemove()).getByRole('button', { name: 'Cancel' }));
    expect(kept()).toContain(it.secret);
    return it;
  }

  it('in the dialog, the sign-in stopped and the dialog closed: the tab keeps no secret', async () => {
    const { secret } = await stopped();
    fireEvent.click(await button('Close'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(kept()).not.toContain(secret);
  });

  it('in the dialog, the sign-in stopped and a new line made: the tab keeps no secret of the old one', async () => {
    const { s, secret } = await stopped();
    s.fresh = true;
    const all = globalThis.fetch;
    vi.stubGlobal('fetch', async (i: RequestInfo | URL, init?: RequestInit) =>
      String(i).endsWith('/claim') ? problem(500, 'internal') : all(i, init),
    );
    await pressButton('Add without Lock');
    fireEvent.click(await button('New line'));
    await waitFor(() => expect(s.lines).toHaveLength(2));
    expect(kept()).not.toContain(secret);
  });

  it('in the dialog, the page brought back as it was: the question is there, and the tab keeps no secret', async () => {
    const { secret } = await onLine();
    act(() => void window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await question();
    expect(kept()).not.toContain(secret);
  });

  it('in the dialog, back in another session: a new line, and nothing of the old one', async () => {
    const { s, rid, secret } = await onLine();
    Object.assign(s, { session: `sd_${'B'.repeat(20)}`, fresh: true, said: null });
    load(returnTo());
    await waitFor(() => expect(s.lines).toHaveLength(2));
    expect(s.lines[1]).not.toBe(rid);
    expect((await screen.findByText(/lem1_/)).textContent).not.toContain(secret);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(kept()).not.toContain(secret);
  });
});
