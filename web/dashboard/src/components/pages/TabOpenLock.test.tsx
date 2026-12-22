// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// /tab/<label> in a browser that holds a lock. The address may come from anyone, and the control plane
// answers what it likes: neither may make this page sign for a key.

import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { Api } from '@/api/client';
import type { MeResponse, TabResolveResponse } from '@/api/types';
import { TabRoute } from '@/components/shell/AppShell';
import { ARM_MS } from '@/lib/arming';
import { captureTabOpen, resetTabOpen, signOutLine, tabNav, writeIntent } from '@/lib/own-tab';
import { SharingStore } from '@/lib/share-store';
import { LockStop, STOP_TEXT, type Lock } from '@/lock/keeper';
import { newTabKey, readHandover, tabLock, writeHandover } from '@/lock/tab';
import { delegated, pinOnly } from '@/test-handover';
import {
  FakeAuthenticator,
  FakeControlPlane,
  fakeLock,
  LockedMachine,
  lockPage,
  makeLock,
  MemoryLockStore,
} from '@/test-lock';
import { share } from '@/test-sharing';
import { app, fakeClock, list, machine, renderSignedIn, terminal } from '@/test-utils';
import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { OWN_TOUCH_MS } from './TabOpenPage';

vi.mock('@lem/runtime/lem-label.js', () => ({
  originCore: async () => 'abcdefghijklmnopqrst',
  resourceOrigin: async () => 'https://rabcdefghijklmnopqrst.u.lem.test',
}));

const LABEL = 'tabcdefghijklmnopqrst';
const I = 'AAAAAAAAAAAAAAAAAAAAAA';
const B = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA';
const CODE = 'DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDA';
const N = 'EEEEEEEEEEEEEEEEEEEEEA';
const K = `B${'A'.repeat(86)}`;
const TRM = 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW';
const APP = 'app_01JDX5Q0Z8K3M4N5P6R7S8T9VW';
const SHR = 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9VW';
const HOST = `https://${LABEL}.u.lem.test`;
const LAND = `${HOST}/__lem/tab/land#i=${I}&c=${CODE}`;
const RESTART = new RegExp(`^${HOST}/__lem/tab/start#w=[\\w-]{22}&k=1&r=${I}$`);
const PIN = pinOnly({
  cpOrigin: 'https://app.lem.test',
  accountId: 'u_1',
  machineId: 'm_a',
  machineKey: decodeBase64Url('11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo'),
  keyVersion: 1,
  resource: TRM,
  tabKey: decodeBase64Url(K),
});
const HANDOVER = writeHandover(PIN);
const session = {
  user: { id: 'u_1', issuer: 'https://id.example', name: 'Ada' },
  tenant: { id: 't_1', name: 'Ada' },
  step_up_fresh: false,
  cp_origin: 'https://app.lem.test',
  own_tab: true,
} as MeResponse;
const cfg = {
  cpOrigin: 'https://app.lem.test',
  originSuffix: 'u.lem.test',
  originPort: '',
  installCommand: null,
};

let replace: MockInstance<(url: string, stuck?: () => void) => void>;

beforeEach(() => {
  fakeClock();
  localStorage.clear();
  sessionStorage.clear();
  replace = vi.spyOn(tabNav, 'replace').mockImplementation(() => {});
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
});
const reset = () => {
  cleanup();
  resetTabOpen();
};
afterEach(() => {
  reset();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const OPEN = { kept: 'known', state: 'open', until: 4_000_000_000 } as const;
const LOCKED = { kept: 'known', state: 'locked' } as const;

function page(
  hash: string,
  lock: Lock & { calls?: ReturnType<typeof fakeLock>['calls'] },
  resolve: TabResolveResponse = { machine_id: 'm_a', resource: TRM },
  land = LAND,
) {
  captureTabOpen({ pathname: `/tab/${LABEL}`, hash, search: '' }, { replaceState: () => {} });
  const order: string[] = [];
  const createTab = vi.fn(async () => {
    order.push('mint');
    return land;
  });
  const api: Partial<Api> = {
    machines: async () => ({ machines: [machine('m_a', 'alpha')] }),
    resources: async (id: string) => list(id, [terminal(TRM, 'shell'), app(APP, 'grafana', 3000)]),
    resolveTab: async () => resolve,
    createTab,
    shared: async () => ({ shares: [share({ id: SHR })], invitations_total: 0 }) as never,
    shares: async () => ({ shares: [] }),
  };
  const sharing = new SharingStore(api as Api, { on: true, apps: true });
  renderSignedIn(<TabRoute label={LABEL} />, { api, sharing, lem: { cfg: cfg as never, session, lock } });
  const delegated = () => (lock.calls ?? []).filter((c) => c.what === 'delegate');
  return { createTab, delegated, order };
}

const mine = (at?: number, label = LABEL, user = 'u_1') => writeIntent(localStorage, label, user, at) ?? '';
const keyed = (w: string, k = K) => `#i=${I}&b=${B}&w=${w}&k=${k}&n=${N}`;
const press = async (arm: string) => {
  await act(() => vi.advanceTimersByTimeAsync(ARM_MS + 100));
  const b = document.querySelector<HTMLElement>(`[data-arm="${arm}"]`);
  if (b === null) throw new Error(`no ${arm} button`);
  fireEvent.pointerDown(b);
  fireEvent.click(b, { detail: 1 });
  await act(async () => {});
};
const went = () => replace.mock.calls.map((c) => c[0]);

describe('the person’s own click', () => {
  it('asks for the handover, then the code, and answers the tab with its own n', async () => {
    const lock = fakeLock(OPEN);
    const p = page(keyed(mine()), lock);
    lock.answer('delegate', async () => {
      p.order.push('delegate');
      return { handover: HANDOVER };
    });
    await waitFor(() => expect(replace).toHaveBeenCalled());
    expect(p.order).toEqual(['delegate', 'mint']);
    expect(p.delegated()[0]?.args).toEqual([{ machineId: 'm_a', resource: TRM }, decodeBase64Url(K)]);
    expect(went()).toEqual([`${LAND}&d=${encodeBase64Url(HANDOVER)}&n=${N}`]);
    // Nothing of it to the control plane.
    const sent = JSON.stringify(p.createTab.mock.calls);
    for (const secret of [K, N, encodeBase64Url(HANDOVER)]) expect(sent).not.toContain(secret);
    // A machine that is not locked lets no tab stay unlocked.
    expect(signOutLine(localStorage)).not.toContain('unlocked');
  });

  it('a tab that was let in is on the sign-out page until the pass ends', async () => {
    const lock = fakeLock({ ...OPEN, until: 4_000_000_000 });
    lock.answer('delegate', async () => ({ handover: writeHandover(delegated(PIN)) }));
    page(keyed(mine()), lock);
    await waitFor(() => expect(replace).toHaveBeenCalled());
    expect(signOutLine(localStorage)).toContain('can stay unlocked in this browser until');
  });

  it('with the lock off on that machine: the word off, with n', async () => {
    const lock = fakeLock({ kept: 'known', state: 'off' });
    lock.answer('delegate', async () => 'off');
    page(keyed(mine()), lock);
    await waitFor(() => expect(went()).toEqual([`${LAND}&o=off&n=${N}`]));
  });

  it('with no lock known after all: says that, and never that it is off', async () => {
    page(keyed(mine()), fakeLock({ kept: 'known', state: 'off' })); // delegate answers null
    await waitFor(() => expect(went()).toEqual([`${LAND}&o=none&n=${N}`]));
  });

  it('no handover, no code: nothing is minted and nowhere is gone to', async () => {
    for (const what of ['identity', 'silent', 'stuck'] as const) {
      const lock = fakeLock(OPEN);
      lock.answer('delegate', () => Promise.reject(new LockStop(what)));
      const { createTab } = page(keyed(mine()), lock);
      await screen.findByText(STOP_TEXT[what]);
      expect(createTab).not.toHaveBeenCalled();
      reset();
    }
    expect(replace).not.toHaveBeenCalled();
  });

  it('a land address not the control plane’s to give gets no handover', async () => {
    const lock = fakeLock(OPEN);
    lock.answer('delegate', async () => ({ handover: HANDOVER }));
    page(keyed(mine()), lock, undefined, `https://evil.test/__lem/tab/land#i=${I}&c=${CODE}`);
    await screen.findByText('Lem answered an unexpected address.');
    expect(replace).not.toHaveBeenCalled();
  });

  it('a tab that came back without a key is sent once for one, then it is a loop; never minted', async () => {
    const lock = fakeLock(OPEN);
    let p = page(`#i=${I}&b=${B}&w=${mine()}`, lock);
    await waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
    expect(went()[0]).toMatch(RESTART);
    expect(p.createTab).not.toHaveBeenCalled();
    reset();
    p = page(`#i=${I}&b=${B}&w=${mine()}`, lock);
    await screen.findByText('The tab came back without what Lem needs to open it.');
    expect(replace).toHaveBeenCalledTimes(1);
    expect(p.createTab).not.toHaveBeenCalled();
  });
});

describe('a crafted address', () => {
  it('never gets a signature, whatever its w, also after Open: the tab starts over with a key of its own', async () => {
    const used = mine();
    localStorage.removeItem(`lem.tab.intent.v1.${used}`);
    const cases = {
      'a w never written': 'CCCCCCCCCCCCCCCCCCCCCA',
      'an old one': mine(Date.now() - 61_000),
      'a used one': used,
      'another label’s': mine(undefined, 'tzzzzzzzzzzzzzzzzzzzz'),
      'another user’s': mine(undefined, LABEL, 'u_2'),
    };
    for (const [name, w] of Object.entries(cases)) {
      replace.mockClear();
      const p = page(keyed(w), fakeLock(OPEN));
      await screen.findByTestId('own-tab-confirm');
      await press('open');
      expect(p.delegated(), name).toEqual([]);
      expect(p.createTab, name).not.toHaveBeenCalled();
      expect(went(), name).toHaveLength(1);
      expect(went()[0], name).toMatch(RESTART);
      expect(went()[0], name).not.toContain(K);
      expect(went()[0], name).not.toContain(w);
      reset();
    }
  });

  it('nor after Unlock', async () => {
    const lock = fakeLock(LOCKED);
    const p = page(keyed('CCCCCCCCCCCCCCCCCCCCCA'), lock);
    await screen.findByTestId('unlock-card');
    await press('unlock');
    await waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
    expect(went()[0]).toMatch(RESTART);
    expect(p.delegated()).toEqual([]);
    expect(p.createTab).not.toHaveBeenCalled();
  });

  it('a key without a w is a bad link', async () => {
    const p = page(`#i=${I}&b=${B}&k=${K}&n=${N}`, fakeLock(OPEN));
    await screen.findByText('This link can’t be used');
    expect(p.delegated()).toEqual([]);
  });
});

describe('a pass that is over', () => {
  it('the click is over with it: after the touch the tab starts over, and the old key is never signed for', async () => {
    const lock = fakeLock(OPEN);
    lock.answer('delegate', () => Promise.reject(new LockStop('unlock')));
    const p = page(keyed(mine()), lock);
    lock.show({ state: 'locked', until: null });
    const card = await screen.findByTestId('unlock-card');
    expect(card.textContent).toContain('shell');
    expect(card.textContent).toContain('alpha');
    expect(p.delegated()).toHaveLength(1);
    lock.answer('delegate', async () => ({ handover: HANDOVER }));
    await press('unlock');
    await waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
    expect(went()[0]).toMatch(RESTART);
    expect(p.delegated()).toHaveLength(1);
    expect(p.createTab).not.toHaveBeenCalled();
  });

  it('the card shows what the confirm page says an app costs', async () => {
    page(`#i=${I}&b=${B}`, fakeLock(LOCKED), { machine_id: 'm_a', resource: APP });
    expect((await screen.findByTestId('unlock-card')).textContent).toContain(
      'You sign in to the app once more there.',
    );
  });

  it('unlocked from elsewhere: asks, and does not go on by itself', async () => {
    const lock = fakeLock(LOCKED);
    page(`#i=${I}&b=${B}`, lock);
    await screen.findByTestId('unlock-card');
    act(() => lock.show(OPEN));
    await act(() => vi.advanceTimersByTimeAsync(OWN_TOUCH_MS + 100));
    await screen.findByTestId('own-tab-confirm');
    expect(replace).not.toHaveBeenCalled();
  });

  it('a touch that ends after the person has left goes nowhere', async () => {
    const lock = fakeLock(LOCKED);
    let end: (o: 'done') => void = () => {};
    lock.answer('unlock', () => new Promise((resolve) => (end = resolve)));
    page(`#i=${I}&b=${B}`, lock);
    await screen.findByTestId('unlock-card');
    await press('unlock');
    cleanup();
    await act(async () => end('done'));
    expect(replace).not.toHaveBeenCalled();
  });

  it('is not taken for no lock while the stored one is still being read', async () => {
    const lock = fakeLock({ kept: 'loading' });
    page(`#i=${I}&b=${B}`, lock);
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(screen.queryByTestId('own-tab-confirm')).toBeNull();
    act(() => lock.show(LOCKED));
    await screen.findByTestId('unlock-card');
  });

  it('a machine with another lock: the card first, though this browser is open', async () => {
    const other = { other: true } as never;
    page(`#i=${I}&b=${B}`, fakeLock({ ...OPEN, machines: new Map([['m_a', other]]) }));
    await screen.findByTestId('unlock-card');
    expect(screen.queryByTestId('own-tab-confirm')).toBeNull();
  });

  it('a machine known to be not locked needs no touch', async () => {
    const stands = { off: true } as never;
    page(`#i=${I}&b=${B}`, fakeLock({ ...LOCKED, machines: new Map([['m_a', stands]]) }));
    await screen.findByTestId('own-tab-confirm');
    expect(screen.queryByTestId('unlock-card')).toBeNull();
  });
});

describe('“this is a share”, as the control plane says it', () => {
  const SHARED = { machine_id: 'm_a', resource: TRM, share_id: SHR };

  it('of one of the owner’s machines: refused, nothing minted', async () => {
    const lock = fakeLock(OPEN);
    lock.answer('machine', () => Promise.reject(new LockStop('identity')));
    const p = page(`#i=${I}&b=${B}&w=${mine()}`, lock, SHARED);
    await screen.findByText(STOP_TEXT.identity);
    expect(lock.calls.find((c) => c.what === 'machine')?.args).toEqual(['m_a', null, true]);
    expect(p.createTab).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it('of what was clicked as the owner’s own: refused, nothing minted', async () => {
    const p = page(keyed(mine()), fakeLock(OPEN), SHARED);
    await screen.findByTestId('own-tab-notice');
    expect(p.createTab).not.toHaveBeenCalled();
    expect(p.delegated()).toEqual([]);
    expect(replace).not.toHaveBeenCalled();
  });

  it('of a stranger’s: opens as it did, with no handover and no card', async () => {
    const lock = fakeLock(LOCKED);
    const p = page(`#i=${I}&b=${B}&w=${mine()}`, lock, SHARED);
    await waitFor(() => expect(went()).toEqual([LAND]));
    expect(p.delegated()).toEqual([]);
  });
});

describe('a browser that knows no lock', () => {
  it('of the account the control plane names, but one of another: refused as a pane is, nothing minted', async () => {
    const lock = fakeLock({ account: true });
    lock.answer('machine', () => Promise.reject(new LockStop('account')));
    const p = page(`#i=${I}&b=${B}&w=${mine()}`, lock);
    await screen.findByText(STOP_TEXT.account);
    expect(p.createTab).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it('asks the machine when the tab was refused for one, and shows the card only if the machine says so', async () => {
    const lock = fakeLock();
    lock.answer('look', async () => {
      lock.show(LOCKED);
      return 'locked';
    });
    page(`#i=${I}&b=${B}&l=1`, lock);
    await screen.findByTestId('unlock-card');
    expect(lock.calls.filter((c) => c.what === 'unlock')).toEqual([]);
    await press('unlock');
    await waitFor(() => expect(went()[0]).toMatch(RESTART));
  });

  it('none found: the ordinary confirm page, and its Open is as it was', async () => {
    const p = page(`#i=${I}&b=${B}&l=1`, fakeLock());
    await screen.findByTestId('own-tab-confirm');
    await press('open');
    await waitFor(() => expect(went()).toEqual([LAND]));
    expect(p.delegated()).toEqual([]);
  });

  it('asks its lock on any other arrival only whether it knows the machine', async () => {
    for (const hash of [`#i=${I}&b=${B}`, `#i=${I}&b=${B}&w=${mine()}`]) {
      const lock = fakeLock();
      page(hash, lock);
      await act(() => vi.advanceTimersByTimeAsync(100));
      expect(lock.calls).toEqual([{ what: 'machine', args: ['m_a', null, false] }]);
      reset();
    }
    expect(went()).toEqual([LAND]);
  });
});

describe('with the real lock and a machine that is locked', () => {
  const DAY = 86_400;
  // Its cryptography takes real time, which waitFor on a page whose clock is stopped does not give. A count
  // of turns is no measure of it: a busy machine goes through thousands before one signature is there.
  const until = async (there: () => boolean) => {
    const end = performance.now() + 4000;
    while (!there() && performance.now() < end)
      await act(() => new Promise<void>((resolve) => void setImmediate(resolve)));
    expect(there()).toBe(true);
  };
  const left = () => replace.mock.calls.length > 0;

  async function locked() {
    let now = 1_800_000_000;
    const clock = () => now;
    const m = await LockedMachine.make('m_a');
    const cp = new FakeControlPlane([m], clock);
    const store = new MemoryLockStore();
    const phone = new FakeAuthenticator();
    const first = lockPage(cp, { store, clock });
    const on = await first.turnOn(phone, 'Lem', [machine('m_a', 'alpha')], (again) => again());
    expect(on).toEqual({ locked: ['m_a'], notLocked: [] });
    const tab = await newTabKey();
    // A page of its own, as /tab is.
    return { m, cp, tab, phone, lock: lockPage(cp, { store, clock }), later: (s: number) => (now += s) };
  }
  const answer = () => new URLSearchParams(new URL(went()[0] ?? '').hash.slice(1));

  it('the click lets the tab in, and the machine takes its proof', async () => {
    const { m, tab, lock } = await locked();
    page(keyed(mine(), encodeBase64Url(tab.pub)), lock);
    await until(left);
    expect(replace).toHaveBeenCalledTimes(1);
    expect(answer().get('n')).toBe(N);
    const h = readHandover(decodeBase64Url(answer().get('d') ?? ''));
    expect(h).toMatchObject({ machineId: 'm_a', resource: TRM, tabKey: tab.pub });
    const shown = await tabLock(h, tab.key).answer({
      cid: 'cid_1',
      permit: 'permit',
      resource: TRM,
      action: 'terminal.attach',
      hostFingerprint: new Uint8Array(32),
      browserFingerprint: new Uint8Array(32),
    });
    expect((await m.shown(shown ?? ''))?.[0]).toBe(2);
  });

  it('a pass that is over: the card, one touch, and the tab starts over', async () => {
    const { tab, lock, phone, later } = await locked();
    later(31 * DAY);
    const get = (o: { publicKey: Parameters<typeof phone.touch>[0] }) => phone.touch(o.publicKey);
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { credentials: { get } }));
    const p = page(keyed(mine(), encodeBase64Url(tab.pub)), lock);
    await until(() => screen.queryByTestId('unlock-card') !== null);
    expect(p.createTab).not.toHaveBeenCalled();
    await press('unlock');
    await until(left);
    expect(replace).toHaveBeenCalledTimes(1);
    expect(went()[0]).toMatch(RESTART);
    expect(phone.asked).toHaveLength(2);
    expect(p.createTab).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('a machine this browser sees for the first time: opens as a pane does, held to the key it has now', async () => {
    const { cp, tab, lock } = await locked();
    const late = await LockedMachine.make('m_b');
    cp.machines.set(late.id, late);
    page(keyed(mine(), encodeBase64Url(tab.pub)), lock, { machine_id: 'm_b', resource: TRM });
    await until(left);
    const h = readHandover(decodeBase64Url(answer().get('d') ?? ''));
    expect(h).toMatchObject({ machineId: 'm_b', delegation: null });
    expect(h?.machineKey).toEqual(late.machineKey);
  });

  it('a machine with another lock: the card for that lock, though this browser is open, and nothing minted', async () => {
    const { cp, tab, lock } = await locked();
    const m = await LockedMachine.make('m_b');
    const theirs = await makeLock({ now: 1_800_000_000 });
    await m.lock(theirs.lockId, theirs.history);
    cp.machines.set(m.id, m);
    const get = (o: { publicKey: Parameters<FakeAuthenticator['touch']>[0] }) =>
      theirs.phone.touch(o.publicKey);
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { credentials: { get } }));
    const p = page(keyed(mine(), encodeBase64Url(tab.pub)), lock, { machine_id: 'm_b', resource: TRM });
    await until(() => screen.queryByTestId('unlock-card') !== null);
    await act(() => vi.advanceTimersByTimeAsync(OWN_TOUCH_MS + 100));
    expect(screen.queryByTestId('own-tab-confirm')).toBeNull();
    expect(p.createTab).not.toHaveBeenCalled();
    await press('unlock');
    await until(left);
    expect(went()[0]).toMatch(RESTART);
    vi.unstubAllGlobals();
  });

  it('called a share by the control plane: nothing is minted', async () => {
    const { tab, lock } = await locked();
    const p = page(keyed(mine(), encodeBase64Url(tab.pub)), lock, {
      machine_id: 'm_a',
      resource: TRM,
      share_id: SHR,
    });
    await until(() => screen.queryByText(STOP_TEXT.identity) !== null);
    expect(p.createTab).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });
});
