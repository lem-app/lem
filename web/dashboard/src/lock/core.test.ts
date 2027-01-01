// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { decodeBase64Url, encodeBase64Url, humanFingerprint } from '@lem/runtime/lem-protocol.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LockReport, MachineSummary } from '@/api/types';
import {
  dismissed,
  fakeLock,
  FakeAuthenticator,
  FakeControlPlane,
  LockedMachine,
  lockPage,
  makeLock,
  memoryStorage,
  MemoryLockStore,
  MemoryNamesStore,
  WebLocks,
} from '@/test-lock';
import { holdStill, quiet } from '@/test-still';
import { must } from '@/test-machine';
import { extend, loadChain, newLock } from './chain';
import { hasPass } from './changes';
import { concat, same } from './codec';
import type { LockKeeper } from './core';
import {
  forMachine,
  LockStop,
  stopText,
  type KeeperDeps,
  type LockView,
  type MachineView,
  type Standing,
  type Stop,
} from './keeper';
import { createdPasskey, decodeSigned, getOptions, signedStatement } from './passkey';
import { signProof, verifyBrowser } from './proof';
import { MAX_LIFE, verifyPass } from './state';
import { challenge, encodeFirst, passIn, type Passkey } from './statements';
import { readNote } from './news';
import { flagOf, setFlag, forgetPasses, type Me } from './store';
import { readHandover, tabLock, newTabKey, writeHandover, type ConnectionAsk } from './tab';
import { begin, newChange } from './touch';
import { keepTransports } from './transports';

let now = 0;
const clock = () => now;
const listed = (...ids: string[]) =>
  ids.map((machine_id) => ({ machine_id, online: true }) as unknown as MachineSummary);
const stop = async (p: Promise<unknown>): Promise<Stop | 'none'> => {
  try {
    await p;
    return 'none';
  } catch (e) {
    if (e instanceof LockStop) return e.what;
    throw e;
  }
};
// The same statement by a release that writes the next version of its kind.
const later = (kind: string, b: Uint8Array): Uint8Array => {
  const at = Buffer.from(b).indexOf(`${kind}-v`) + kind.length + 2;
  return b.map((v, i) => (i === at ? 0x33 : v));
};
// How a machine stands to this browser's lock, by all that the view says of it.
const where = (l: LockKeeper, id = 'mch_1') => {
  const m = l.view.machines.get(id);
  return m?.behind ? 'behind' : m?.other ? 'other' : m?.stands;
};
const ask = (resource = 'trm_1'): ConnectionAsk => ({
  cid: 'cid_1',
  permit: 'permit',
  resource,
  action: 'terminal.attach',
  hostFingerprint: new Uint8Array(32).fill(1),
  browserFingerprint: new Uint8Array(32).fill(2),
});

holdStill();

beforeEach(() => {
  now = 1_800_000_000;
  vi.stubGlobal('localStorage', memoryStorage());
});

// Each browser has its own storage; the page that is asked next is the one whose storage is in place.
class Browser {
  readonly storage = memoryStorage();
  private readonly navigator = { locks: new WebLocks() };
  readonly store = new MemoryLockStore();
  readonly names = new MemoryNamesStore();
  lock: LockKeeper;
  readonly cp: FakeControlPlane;

  constructor(cp: FakeControlPlane, o: Partial<KeeperDeps> = {}) {
    this.cp = cp;
    this.here();
    this.lock = this.page(o);
  }

  here(): this {
    vi.stubGlobal('localStorage', this.storage);
    vi.stubGlobal('navigator', this.navigator);
    return this;
  }

  page(o: Partial<KeeperDeps> = {}): LockKeeper {
    return lockPage(this.cp, { store: this.store, names: this.names, clock, ...o });
  }
}

async function world(...ids: string[]) {
  const machines = await Promise.all((ids.length > 0 ? ids : ['mch_1']).map((id) => LockedMachine.make(id)));
  const cp = new FakeControlPlane(machines, clock);
  const [m] = machines;
  if (m === undefined) throw new Error('no machine');
  return { cp, m, machines };
}

// Lock turned on in one browser, on every machine.
async function locked(...ids: string[]) {
  const w = await world(...ids);
  const b = new Browser(w.cp);
  const phone = new FakeAuthenticator();
  const all = listed(...w.machines.map((m) => m.id));
  expect(await b.lock.turnOn(phone, 'Lem', all, (again) => again())).toHaveProperty('locked');
  b.lock.leaveNew();
  return { ...w, b, phone, all };
}

const there = <T>(x: T | null | undefined): T => {
  if (x == null) throw new Error('missing');
  return x;
};

// Changes made at machine m, past every browser here.
async function signed(m: LockedMachine, passkeys: readonly Passkey[], phone: FakeAuthenticator, n = 1) {
  const { state, ...chain } = there(m.chain);
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ]);
  const browserKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const who = { accountId: 'u_1', browserKey };
  let own = await loadChain(state.lockId, chain);
  for (let i = 0; i < n; i++)
    own = await extend(own, [
      await newChange(own, { passkeys }, who, { from: now - 60, until: now + MAX_LIFE - 60 }, phone.touch),
    ]);
  await m.lock(state.lockId, own);
}

const go = (again: () => void) => again();

const given = {
  id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9V1',
  resource: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9VX',
  grantee: 'u_2',
  role: 'terminal.viewer' as const,
  not_after: 1_800_000_000_000,
};

// A request with Changes in it.
const handed = (q: { request: string }) => q.request.length > 92;

async function anotherPasskey(b: Pick<Browser, 'lock'>, phone = new FakeAuthenticator()) {
  phone.credentialId.set(crypto.getRandomValues(new Uint8Array(16)));
  return { phone, passkey: createdPasskey(await phone.create(b.lock.newPasskey('Lem')), now) };
}

describe('with Lock off', () => {
  it.each([
    ['offered', 'AA'],
    ['not offered', undefined],
  ])('and %s, asks nobody, stores nothing, reads nothing and shows no dialog', async (is, shown) => {
    const { cp } = await world();
    const store = new MemoryLockStore();
    const touched: string[] = [];
    const watched = new Proxy(store, {
      get: (t, k: keyof MemoryLockStore) => {
        if (k !== 'watch') touched.push(k);
        return t[k];
      },
    });
    const lock = lockPage(cp, { store: watched, clock, offered: is === 'offered' });
    // From the first render on.
    expect(lock.view.offered).toBe(is === 'offered');
    const key = { pub: encodeBase64Url(new Uint8Array(32)), key_version: 1 };
    expect(await lock.machine('mch_1', null)).toBeNull();
    // Whatever key the control plane names: the page goes by it as it always has.
    expect(await lock.machine('mch_1', key)).toBeNull();
    expect(await lock.connection('mch_1', ask())).toBe(shown);
    expect(await lock.secret('mch_1', new Uint8Array(65))).toBe(shown);
    lock.online(listed('mch_1'));
    await quiet();
    expect(lock.view).toMatchObject({ state: 'off', kept: 'none', account: false });
    expect(cp.requests).toHaveLength(0);
    expect(touched).toEqual([]);
    expect(Object.keys(localStorage)).toEqual([]);
    expect(lock.view).toMatchObject({
      kept: 'none',
      awaits: false,
      asking: false,
      offered: is === 'offered',
    });
  });

  it('is not what a known lock becomes where the control plane leaves out that it offers one', async () => {
    const { b, cp, all, phone } = await locked();
    const page = b.page({ offered: false });
    await vi.waitFor(() => expect(page.view.kept).toBe('known'));
    expect(page.view).toMatchObject({ state: 'open', offered: false });
    // The key it is held to, what it is shown, and every Change.
    const other = await LockedMachine.make('mch_1');
    const named = { pub: encodeBase64Url(other.machineKey), key_version: 1 };
    expect(await stop(page.machine('mch_1', named))).toBe('identity');
    expect((await page.connection('mch_1', ask()))?.length).toBeGreaterThan(2);
    expect(await page.change({ signOut: true }, phone, all)).toBe('done');
    expect(cp.machines.get('mch_1')?.chain?.changes).toHaveLength(1);
    // A browser that learns of it from a machine is stopped, and has its way in.
    const c = new Browser(cp, { offered: false });
    expect(await stop(c.lock.heed('mch_1', 'pass_required'))).toBe('unlock');
    expect(await c.lock.unlock(phone)).toBe('done');
    expect(c.lock.view.state).toBe('open');
    // Once it is over a machine can still tell this browser from one that knows nothing of Lock.
    expect(await page.change({ off: true }, phone, all)).toBe('done');
    const over = b.here().page({ offered: false });
    expect(await over.connection('mch_1', ask())).toBe('AA');
  });

  it('a refusal the control plane made up shows no card', async () => {
    const { cp } = await world();
    const { lock } = new Browser(cp);
    // Worth once more, as the machine itself says that it is off.
    expect(await stop(lock.heed('mch_1', 'pass_required'))).toBe('none');
    expect(lock.view.state).toBe('off');
  });
});

describe('turning Lock on', () => {
  it('takes two touches and locks every machine that is there', async () => {
    const { b, phone, machines } = await locked('mch_1', 'mch_2');
    expect(phone.touches).toBe(1);
    for (const m of machines) {
      expect(m.state).toBe('on');
      expect(where(b.lock, m.id)).toBe('locked');
    }
    expect(b.lock.view).toMatchObject({ state: 'open', kept: 'known', pending: null });
  });

  it('locks nothing without the second touch, and goes on with the same passkey', async () => {
    const { cp, m } = await world();
    const b = new Browser(cp);
    const phone = new FakeAuthenticator();
    const refuse = (again: () => void) => {
      phone.refuse = true;
      again();
    };
    expect(await b.lock.turnOn(phone, 'Lem', listed('mch_1'), refuse)).toBe('declined');
    expect(m.state).toBe('off');
    expect(b.lock.view).toMatchObject({ state: 'off', kept: 'none' });
    const create = vi.spyOn(phone, 'create');
    expect(await b.lock.turnOn(phone, 'Lem', listed('mch_1'), (again) => again())).toHaveProperty('locked');
    expect(create).not.toHaveBeenCalled();
    expect(m.state).toBe('on');
  });

  it('has its pass run from the second press', async () => {
    const { cp } = await world();
    const b = new Browser(cp);
    const later = (again: () => void) => {
      now += 600;
      again();
    };
    expect(await b.lock.turnOn(new FakeAuthenticator(), 'Lem', listed('mch_1'), later)).toHaveProperty(
      'locked',
      ['mch_1'],
    );
    const { pass } = there(await b.store.me('u_1'));
    expect(passIn(decodeSigned(pass).statement).issuedAt).toBe(now - 300);
  });

  it('leaves no lock where the key to its names could not be written', async () => {
    const { cp, m } = await world();
    const b = new Browser(cp);
    b.names.keepLockNamesKey = () => Promise.reject(new DOMException('the disk is full', 'AbortError'));
    expect(await stop(b.lock.turnOn(new FakeAuthenticator(), 'Lem', listed('mch_1'), go))).toBe('unsaved');
    expect(await b.store.chain('u_1')).toBeNull();
    expect(m.state).toBe('off');
  });

  it('makes no second lock beside one that a machine shows', async () => {
    const { cp } = await locked();
    const b = new Browser(cp);
    const phone = new FakeAuthenticator();
    expect(await b.lock.turnOn(phone, 'Lem', listed('mch_1'), (again) => again())).toBe('locked');
    expect(phone.touches).toBe(0);
  });

  it('knows a machine by the first key it is seen with, whenever that is, and by no other after', async () => {
    const { b, cp, all } = await locked();
    // One that was off, came back, or that another browser added.
    const late = await LockedMachine.make('mch_2');
    cp.machines.set('mch_2', late);
    expect(await stop(b.lock.machine('mch_2', late.hostKey))).toBe('none');
    expect((await b.store.machine('u_1', 'mch_2'))?.machineKey).toEqual(late.machineKey);
    // Another key after that is refused, also under a higher number, whatever it says and in every page.
    for (const keyVersion of [1, 2]) {
      const liar = await LockedMachine.make('mch_2', { keyVersion });
      cp.machines.set('mch_2', liar);
      for (const page of [b.lock, b.page()]) {
        expect(await stop(page.machine('mch_2', liar.hostKey))).toBe('identity');
        await page.look([...all, ...listed('mch_2')]);
        await vi.waitFor(() => expect(where(page, 'mch_2')).toBe('changed'));
        expect(await stop(page.lockMachine('mch_2'))).toBe('identity');
        expect(await stop(page.machine('mch_2', liar.hostKey))).toBe('identity');
      }
      expect(liar.state).toBe('off');
      expect((await b.store.machine('u_1', 'mch_2'))?.machineKey).toEqual(late.machineKey);
    }
  });

  it('goes by what a machine says after the start, though an answer from before it is still under way', async () => {
    const { cp, m } = await world();
    const b = new Browser(cp);
    const all = listed('mch_1');
    let slow = false;
    const [open, ended] = [
      { ...given, id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9V1' },
      { ...given, ended: true as const },
    ];
    m.shares = [open];
    b.lock.subscribe(() => {
      if (b.lock.view.state !== 'open' || slow) return;
      slow = true;
      void b.lock.look(all);
    });
    cp.relay = async (r) => {
      // Signed before the start, and handed over after it.
      if (slow && m.state === 'off') await vi.waitFor(() => expect(m.state).toBe('on'));
      if (m.state === 'on') m.shares = [ended];
      return [r];
    };
    expect(await b.lock.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toEqual({
      locked: ['mch_1'],
      notLocked: [],
    });
    expect(slow).toBe(true);
    // Nor are the shares those of before: a machine called locked has said so together with them.
    expect(b.lock.view.machines.get('mch_1')?.shares).toMatchObject([{ ended: true }]);
  });

  it('works again right after it was turned off, though the machines have new secrets by then', async () => {
    const { b, machines, phone: first, all } = await locked('mch_1', 'mch_2');
    let phone = first;
    for (let i = 0; i < 2; i++) {
      expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
      await vi.waitFor(() => expect(machines.map((m) => m.state)).toEqual(['off', 'off']));
      phone = new FakeAuthenticator();
      expect(await b.lock.turnOn(phone, 'Lem', all, go)).toEqual({
        locked: ['mch_1', 'mch_2'],
        notLocked: [],
      });
    }
  });

  it('tells the page each time a machine has a new secret, and not otherwise', async () => {
    const { cp } = await world();
    const told: string[] = [];
    const b = new Browser(cp, { renewed: (id) => void told.push(id) });
    const all = listed('mch_1');
    const phone = new FakeAuthenticator();
    const since = () => told.splice(0).length;
    await b.lock.turnOn(phone, 'Lem', all, go);
    // Once when it was first heard, and once for the start.
    expect(since()).toBe(2);
    await b.lock.look(all);
    expect(since()).toBe(0);
    // One that another browser caused.
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_1', 'pass_required'));
    expect(await c.lock.unlock(phone)).toBe('done');
    expect(await c.lock.change({ signOut: true }, phone, all)).toBe('done');
    b.here();
    await b.lock.look(all);
    expect(since()).toBe(1);
  });

  it('tells it too where another tab turned Lock on and heard the machine first', async () => {
    const { cp } = await world();
    const told: string[] = [];
    const b = new Browser(cp, { renewed: (id) => void told.push(id) });
    const all = listed('mch_1');
    await b.lock.look(all);
    told.length = 0;
    await b.page().turnOn(new FakeAuthenticator(), 'Lem', all, go);
    b.store.wrote();
    await vi.waitFor(() => expect(b.lock.view.state).toBe('open'));
    await b.lock.look(all);
    expect(told).toContain('mch_1');
  });

  it('asks a machine that was off once it is there, and locks it with one press', async () => {
    const { cp, machines } = await world('mch_1', 'mch_2');
    const b = new Browser(cp);
    const off = listed('mch_2').map((x) => ({ ...x, online: false }));
    const phone = new FakeAuthenticator();
    expect(await b.lock.turnOn(phone, 'Lem', [...listed('mch_1'), ...off], go)).toMatchObject({
      notLocked: ['mch_2'],
    });
    const all = listed('mch_1', 'mch_2');
    b.lock.online(all);
    await vi.waitFor(() => expect(where(b.lock, 'mch_2')).toBe('unlocked'));
    // Not before the press.
    expect(machines[1]?.state).toBe('off');
    const asked = cp.requests.length;
    now += 60;
    b.lock.online(all);
    await quiet();
    expect(cp.requests).toHaveLength(asked);
    const { touches } = phone;
    await b.lock.lockMachine('mch_2');
    expect(where(b.lock, 'mch_2')).toBe('locked');
    expect(machines[1]?.state).toBe('on');
    expect(phone.touches).toBe(touches);
  });

  it('that is over is not waited for at a known machine which never had it', async () => {
    const { b, cp, phone } = await locked();
    cp.machines.set('mch_2', await LockedMachine.make('mch_2'));
    const all = listed('mch_1', 'mch_2');
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    await b.lock.look(all);
    await vi.waitFor(() => expect(where(b.lock, 'mch_2')).toBe('unlocked'));
    await b.lock.taken('mch_2');
  });

  it('is off again at a machine that lost its lock, and never by the word of another key', async () => {
    const { b, cp, m } = await locked();
    const liar = await LockedMachine.make('mch_1');
    cp.machines.set('mch_1', liar);
    await b.lock.look(listed('mch_1'));
    expect(where(b.lock)).toBe('changed');
    expect(b.lock.view).toMatchObject({ state: 'open', mayRetire: false });
    cp.machines.set('mch_1', m);
    await m.unlock();
    await b.lock.look(listed('mch_1'));
    expect(where(b.lock)).toBe('unlocked');
    expect(b.lock.view.state).toBe('off');
  });
});

describe('another browser', () => {
  it('is asked for one touch, and knows the machines by the first one', async () => {
    const { cp, phone, m } = await locked();
    const b = new Browser(cp);
    expect(await stop(b.lock.heed('mch_1', 'pass_required'))).toBe('unlock');
    expect(b.lock.view.state).toBe('locked');
    expect(flagOf('u_1')).toBeNull();
    expect(await b.lock.unlock(phone)).toBe('done');
    expect(b.lock.view.state).toBe('open');
    const known = await b.lock.machine('mch_1', m.hostKey);
    expect(known?.machineKey).toEqual(m.machineKey);
  });

  it('says that a machine answers with another key, also once it is called offline, until its own is back', async () => {
    const { b, cp, m, all } = await locked();
    const liar = await LockedMachine.make('mch_1');
    cp.machines.set('mch_1', liar);
    await b.lock.look(all);
    expect(where(b.lock)).toBe('changed');
    expect(await stop(b.lock.machine('mch_1', liar.hostKey))).toBe('identity');
    const shown = (await b.lock.connection('mch_1', ask())) ?? '';
    expect(await liar.shown(shown).catch(() => null)).toBeNull();
    // By the word of whoever names the keys.
    await b.lock.look(all.map((x) => ({ ...x, online: false })));
    expect(where(b.lock)).toBe('changed');
    cp.machines.set('mch_1', m);
    await b.lock.look(all);
    expect(where(b.lock)).toBe('locked');
  });

  it('tells by the code a machine prints whether it is that one, and takes a key that changed by it', async () => {
    const { b, cp, m, all } = await locked();
    const code = async (x: LockedMachine) => humanFingerprint(x.machineKey);
    expect(await b.lock.trust('mch_1', (await code(m)).toLowerCase().replaceAll('-', ' '))).toBe(true);
    expect(where(b.lock)).toBe('locked');
    const anew = await LockedMachine.make('mch_1');
    expect(await b.lock.trust('mch_1', await code(anew))).toBe(false);
    expect(await b.lock.trust('mch_1', '')).toBe(false);
    cp.machines.set('mch_1', anew);
    await b.lock.look(all);
    // The old code is not that of what answers now.
    expect(await b.lock.trust('mch_1', await code(m))).toBe(false);
    expect(await stop(b.lock.machine('mch_1', anew.hostKey))).toBe('identity');
    expect(await b.lock.trust('mch_1', await code(anew))).toBe(true);
    expect(await stop(b.lock.machine('mch_1', anew.hostKey))).toBe('none');
    expect(where(b.lock)).toBe('unlocked');
  });

  it('takes no lock but the one its own passkey names, though the passkey is in it', async () => {
    const { cp, phone, m, b: first } = await locked();
    const [own] = first.lock.view.passkeys;
    if (own === undefined) throw new Error('no passkey');
    const theirs = await makeLock({ now, extra: [own] });
    const liar = await LockedMachine.make('mch_1');
    await liar.lock(theirs.lockId, theirs.history);
    cp.machines.set('mch_1', liar);
    const b = new Browser(cp);
    await stop(b.lock.heed('mch_1', 'pass_required'));
    expect(await b.lock.unlock(phone)).toBe('other-passkey');
    expect(b.lock.view.state).toBe('locked');
    expect(flagOf('u_1')).toBeNull();
    // The real one, once a machine shows it, is asked about next.
    cp.machines.set('mch_1', m);
    await stop(b.lock.heed('mch_1', 'pass_required'));
    await b.lock.unlock(phone);
    expect(await b.lock.unlock(phone)).toBe('done');
    expect(await stop(b.lock.machine('mch_1', liar.hostKey))).toBe('identity');
  });
});

describe('a lock of another account or another dashboard', () => {
  it('is not one to touch for', async () => {
    for (const o of [{ accountId: 'u_2' }, { origin: 'https://app.other.test' }]) {
      const { cp, m } = await world();
      const theirs = await makeLock({ now, ...o });
      await m.lock(theirs.lockId, theirs.history);
      expect(await stop(new Browser(cp).lock.heed('mch_1', 'pass_required'))).toBe('refused');
    }
  });
});

describe('the key a machine is held to', () => {
  it('is the one this browser knows, whatever the control plane names', async () => {
    const { b, m } = await locked();
    expect(await stop(b.lock.machine('mch_1', m.hostKey))).toBe('none');
    const asked = b.cp.requests.length;
    const old = await LockedMachine.make('mch_1');
    expect(await stop(b.lock.machine('mch_1', old.hostKey))).toBe('identity');
    // Not even worth a question.
    expect(b.cp.requests).toHaveLength(asked);
    for (const keyVersion of [1, 2]) {
      const liar = await LockedMachine.make('mch_1', { keyVersion });
      expect(await stop(b.lock.machine('mch_1', liar.hostKey))).toBe('identity');
      b.cp.machines.set('mch_1', liar);
      expect(await stop(b.lock.machine('mch_1', liar.hostKey))).toBe('identity');
      b.cp.machines.set('mch_1', m);
    }
  });

  it('is not one that the control plane names beside another that signs, at first sight either', async () => {
    const { b, cp } = await locked();
    const [two, three, liar] = await Promise.all(
      ['mch_2', 'mch_3', 'mch_3'].map((id) => LockedMachine.make(id)),
    );
    if (two === undefined || three === undefined || liar === undefined) throw new Error('no machines');
    cp.machines.set('mch_2', two).set('mch_3', liar);
    expect(await stop(b.lock.machine('mch_2', three.hostKey))).toBe('identity');
    // It was added with its key, and another answers before it was ever heard.
    await b.lock.added('mch_3', three.machineKey, 1);
    expect(await stop(b.lock.machine('mch_3', three.hostKey))).toBe('identity');
  });

  it('holds for a machine offered as a share, or under another account', async () => {
    const { b, cp } = await locked();
    expect(await stop(b.lock.machine('mch_1', null, true))).toBe('owner');
    expect(await stop(b.lock.machine('mch_7', null, true))).toBe('none');
    const other = b.page({ accountId: 'u_2' });
    expect(await stop(other.machine('mch_7', null))).toBe('account');
    expect(other.view.account).toBe(true);
    await other.accept();
    expect(await stop(other.machine('mch_7', null))).toBe('none');
    expect(await stop(other.machine('mch_1', null))).toBe('owner');
    expect(cp.requests.some((q) => q.machine_id === 'mch_7')).toBe(false);
  });

  it('is shown nothing sealed to another', async () => {
    const { b, m } = await locked();
    const lock = await b.lock.connection('mch_1', ask());
    const plain = await m.shown(lock ?? '');
    expect(plain?.[0]).toBe(1);
    expect(await b.lock.connection('mch_2', ask())).toBe('AA');
  });
});

describe('what this browser kept', () => {
  it('that cannot be read is no reason to go on without a lock', async () => {
    const { b } = await locked();
    const broken = Object.assign(new MemoryLockStore(), {
      chain: () => Promise.reject(new Error('no database')),
    });
    const lock = b.page({ store: broken });
    expect(await stop(lock.machine('mch_1', null))).toBe('storage');
    expect(await stop(lock.connection('mch_1', ask()))).toBe('storage');
  });

  it('that a later release wrote is not read either, and says so', async () => {
    const { b, phone, all } = await locked();
    expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    const kept = await b.store.chain('u_1');
    const [change] = kept?.changes ?? [];
    if (kept === null || change === undefined) throw new Error('no Change');
    const statement = later('lem-lock-change', decodeSigned(change).statement);
    const signed = signedStatement(
      statement,
      await phone.touch(getOptions('app.lem.test', await challenge(statement))),
    );
    for (const by of [{ first: later('lem-lock-first', kept.first) }, { changes: [signed] }]) {
      const lock = b.page({ store: Object.assign(b.store, { chain: async () => ({ ...kept, ...by }) }) });
      expect(await stop(lock.machine('mch_1', null))).toBe('newer');
      expect(await stop(lock.connection('mch_1', ask()))).toBe('newer');
      expect(lock.view).toMatchObject({ kept: 'unreadable', unread: 'newer' });
    }
  });

  it('that is gone leaves nothing to say about what a locked machine has taken', async () => {
    const { b, m } = await locked();
    expect(await stop(b.page({ store: new MemoryLockStore() }).taken('mch_1'))).toBe('unlock');
    // One that signs that it is off has taken all there is to take.
    await m.unlock();
    await b.page({ store: new MemoryLockStore() }).taken('mch_1');
  });

  it('that is gone has to be shown again by a machine, and touched for', async () => {
    const { b, phone } = await locked();
    const lock = b.page({ store: new MemoryLockStore() });
    expect(await stop(lock.machine('mch_1', null))).toBe('unlock');
    expect(await lock.unlock(phone)).toBe('done');
    expect(await stop(lock.machine('mch_1', null))).toBe('none');
  });

  it('is used by no page that was closed', async () => {
    const { b, m } = await locked();
    b.lock.close();
    expect(await stop(b.lock.machine('mch_1', m.hostKey))).toBe('refused');
    expect(await stop(b.lock.connection('mch_1', ask()))).toBe('refused');
  });

  it('opens the next page without a touch, until the pass ends by its own clock', async () => {
    const { b } = await locked();
    const lock = b.page();
    expect(await stop(lock.machine('mch_1', null))).toBe('none');
    expect(lock.view).toMatchObject({ state: 'open', until: now - 300 + MAX_LIFE });
    now += MAX_LIFE;
    expect(await stop(lock.machine('mch_1', null))).toBe('unlock');
    expect(await lock.connection('mch_1', ask())).toBe('AA');
  });

  it('is asked for a touch again after signing out, and a touch under way then leaves nothing', async () => {
    const { b, phone } = await locked();
    const before = await b.store.chain('u_1');
    const kept = await b.store.me('u_1');
    const late = b.lock.unlock({
      touch: async (o) => {
        await forgetPasses(b.store);
        return phone.touch(o);
      },
    });
    expect(await stop(late)).toBe('storage');
    expect(await b.store.me('u_1')).toBeNull();
    // And should deleting have failed, what is left counts for nothing.
    if (kept !== null) await b.store.keepMe('u_1', kept, must(await b.store.chain('u_1')));
    expect(await b.store.chain('u_1')).toEqual(before);
    const lock = b.page();
    expect(await stop(lock.machine('mch_1', null))).toBe('unlock');
    expect(lock.view.state).toBe('locked');
  });
});

describe('a Change', () => {
  it('counts when the machine signed that it has it, and not before', async () => {
    const { b, cp, m, all, phone } = await locked();
    const { phone: second, passkey } = await anotherPasskey(b);
    cp.drop = handed;
    expect(await b.lock.change({ add: passkey, name: '' }, phone, all)).toBe('done');
    expect(b.lock.view.pending).toBe('add');
    expect(b.lock.view.passkeys.map((p) => p.state)).toEqual(['in', 'adding']);
    cp.drop = () => false;
    // The control plane's own machine has it, and says so under the key the control plane names.
    const pending = await b.store.pending('u_1');
    if (m.chain === null || pending === null) throw new Error('nothing pending');
    const liar = await LockedMachine.make('mch_1');
    await liar.lock(m.chain.state.lockId, { ...m.chain, changes: [pending] });
    cp.machines.set('mch_1', liar);
    await b.lock.look(all);
    expect(b.lock.view.pending).toBe('add');
    expect(b.lock.view.passkeys.map((p) => p.state)).toEqual(['in', 'adding']);
    cp.machines.set('mch_1', m);
    await b.lock.taken('mch_1');
    expect(b.lock.view.pending).toBeNull();
    expect(m.chain?.state.passkeys).toHaveLength(2);
    expect(second.touches).toBe(0);
    expect(phone.asked.at(-1)).toHaveLength(1);
  });

  it('is sent again after a reload, and the same one', async () => {
    const { b, cp, m, all, phone } = await locked();
    cp.drop = handed;
    expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    const pending = await b.store.pending('u_1');
    expect(pending !== null && hasPass(pending)).toBe(true);
    const lock = b.page();
    expect(await lock.change({ off: true }, phone, all)).toBe('pending');
    cp.drop = () => false;
    await lock.taken('mch_1');
    expect(m.chain?.changes[0]).toEqual(pending);
    expect(await b.store.pending('u_1')).toBeNull();
  });

  it('signed by a page that closed before it arrived is sent once the next one has its machine list', async () => {
    const { b, cp, m, phone, all } = await locked();
    cp.drop = handed;
    expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    b.lock.close();
    const { touches } = phone;
    cp.drop = () => false;
    const next = b.page();
    next.online(all);
    await vi.waitFor(() => expect(next.view).toMatchObject({ state: 'open', pending: null }));
    expect(m.chain?.changes).toHaveLength(1);
    expect(phone.touches).toBe(touches);
    // And then nobody is asked anything for a while.
    const asked = cp.requests.length;
    now += 3000;
    next.online(all.map((x) => ({ ...x, online: false })));
    next.online(all);
    await quiet();
    expect(cp.requests).toHaveLength(asked);
  });

  it('is sent again when a machine comes online, or is still there after a while', async () => {
    const { b, cp, m, phone, all } = await locked();
    b.lock.online(all);
    cp.drop = handed;
    expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    const asked = cp.requests.length;
    b.lock.online(all);
    await quiet();
    expect(cp.requests).toHaveLength(asked);
    now += 60;
    b.lock.online(all);
    await vi.waitFor(() => expect(cp.requests.length).toBeGreaterThan(asked));
    await quiet();
    expect(b.lock.view.pending).toBe('signOut');
    cp.drop = () => false;
    b.lock.online(all.map((x) => ({ ...x, online: false })));
    b.lock.online(all);
    await vi.waitFor(() => expect(b.lock.view.pending).toBeNull());
    expect(m.chain?.changes).toHaveLength(1);
  });

  it('that one machine took goes to the others when they come online', async () => {
    const { b, cp, m, phone, all } = await locked('mch_1', 'mch_2');
    cp.machines.delete('mch_1');
    expect(await b.lock.change({ signOut: true }, phone, listed('mch_2'))).toBe('done');
    cp.machines.set('mch_1', m);
    const next = b.page();
    next.online(all);
    await vi.waitFor(() => expect(where(next)).toBe('locked'));
    expect(m.chain?.changes).toHaveLength(1);
  });

  it('goes to a machine as soon as it is reached, whatever for', async () => {
    const reach: ((k: LockKeeper) => Promise<unknown>)[] = [
      (k) => k.look(listed('mch_1')),
      (k) => k.heed('mch_1', 'clock'),
    ];
    for (const fn of reach) {
      vi.stubGlobal('localStorage', memoryStorage());
      const { b, cp, m, phone, all } = await locked();
      cp.drop = handed;
      expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
      cp.drop = () => false;
      await stop(fn(b.lock));
      await vi.waitFor(() => expect(b.lock.view.pending).toBeNull());
      expect(m.chain?.changes).toHaveLength(1);
      expect(where(b.lock)).toBe('locked');
    }
  });

  it('raises no dialog for a second one while the first is on its way', async () => {
    const { b, cp, phone, all } = await locked();
    cp.drop = handed;
    expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    expect(b.lock.view.pending).toBe('signOut');
    const { touches } = phone;
    expect(await b.lock.change({ off: true }, phone, all)).toBe('pending');
    expect(phone.touches).toBe(touches);
  });

  it('that another one overtook during the touch is lost, and does not stop the next', async () => {
    const { b, cp, m, phone, all } = await locked();
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_1', 'pass_required'));
    expect(await c.lock.unlock(phone)).toBe('done');
    // This page hears of the other's Change before its own is signed.
    const touch: FakeAuthenticator['touch'] = async (o) => {
      b.here();
      expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
      c.here();
      await c.lock.look(all);
      return phone.touch(o);
    };
    expect(await c.lock.change({ signOut: true }, { touch }, all)).toBe('lost');
    expect(c.lock.view).toMatchObject({ pending: null, lost: 'signOut' });
    expect(await c.store.pending('u_1')).toBeNull();
    expect(await c.lock.change({ signOut: true }, phone, all)).toBe('done');
    expect(m.chain?.changes).toHaveLength(2);
    expect(where(c.lock)).toBe('locked');
  });

  it('that was taken, in a page that ended before it had dropped it, does not stop the next', async () => {
    const { b, phone, all } = await locked();
    const drop = b.store.dropPending;
    b.store.dropPending = () => Promise.reject(new Error('gone'));
    await b.lock.change({ signOut: true }, phone, all).catch(() => {});
    expect((await b.store.chain('u_1'))?.changes).toHaveLength(1);
    expect(await b.store.pending('u_1')).not.toBeNull();
    b.lock.close();
    b.store.dropPending = drop;
    const next = b.page();
    await vi.waitFor(() => expect(next.view.kept).toBe('known'));
    expect(next.view).toMatchObject({ pending: null, lost: null });
    expect(await b.store.pending('u_1')).toBeNull();
    expect(await next.change({ signOut: true }, phone, all)).toBe('done');
  });

  it('that another one overtook, in a page that ended before it had dropped it, is lost', async () => {
    const { b, cp, phone, all } = await locked();
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_1', 'pass_required'));
    expect(await c.lock.unlock(phone)).toBe('done');
    b.here();
    cp.drop = handed;
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    c.here();
    cp.drop = () => false;
    expect(await c.lock.change({ signOut: true }, phone, all)).toBe('done');
    b.here();
    const drop = b.store.dropPending;
    b.store.dropPending = () => Promise.reject(new Error('gone'));
    await b.lock.look(all).catch(() => {});
    expect(await b.store.pending('u_1')).not.toBeNull();
    b.lock.close();
    b.store.dropPending = drop;
    const next = b.page();
    await vi.waitFor(() => expect(next.view.kept).toBe('known'));
    expect(next.view).toMatchObject({ pending: null, lost: 'off' });
    expect(await next.change({ signOut: true }, phone, all)).toBe('done');
    expect(next.view.lost).toBeNull();
  });

  it('that turns Lock off is made without a pass here, and brings none', async () => {
    const { b, m, phone, all } = await locked();
    await b.store.forgetMe();
    b.store.wrote();
    await quiet();
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    expect(m.state).toBe('off');
  });

  it('is noted as made here before it is written, and so is a new lock', async () => {
    const { b, phone, all } = await locked();
    const { replaceChain, keepPending } = b.store;
    const noted: (string | null)[] = [];
    b.store.replaceChain = (...a) => {
      noted.push(readNote('u_1'));
      return replaceChain(...a);
    };
    b.store.keepPending = (...a) => {
      noted.push(readNote('u_1'));
      return keepPending(...a);
    };
    let before = readNote('u_1');
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    expect(noted.pop()).not.toBe(before);
    before = readNote('u_1');
    expect(await b.lock.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toHaveProperty('locked');
    expect(noted.pop()).not.toBe(before);
  });

  it('is never kept on a history that another tab has moved on, even with no word of it', async () => {
    const { b, cp, m, phone, all } = await locked();
    const page = b.page();
    const touch: FakeAuthenticator['touch'] = async (o) => {
      expect(await page.change({ signOut: true }, phone, all)).toBe('done');
      // Nor can any machine tell it now.
      cp.machines.delete('mch_1');
      return phone.touch(o);
    };
    expect(await b.lock.change({ off: true }, { touch }, all)).toBe('lost');
    expect(await b.store.pending('u_1')).toBeNull();
    expect(b.lock.view).toMatchObject({ pending: null, lost: 'off' });
    cp.machines.set('mch_1', m);
    expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
  });

  it('is made on what the store has, where another tab was further than the machine said', async () => {
    const { b, cp, phone, all } = await locked();
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_1', 'pass_required'));
    expect(await c.lock.unlock(phone)).toBe('done');
    expect(await c.lock.change({ signOut: true }, phone, all)).toBe('done');
    b.here();
    const page = b.page();
    const keep = b.store.keepChain;
    // The other tab learns of that one and makes the next while this one is about to write.
    b.store.keepChain = async (x) => {
      b.store.keepChain = keep;
      await page.look(all);
      expect(await page.unlock(phone)).toBe('done');
      expect(await page.change({ signOut: true }, phone, all)).toBe('done');
      return keep(x);
    };
    await b.lock.look(all);
    expect((await b.store.chain('u_1'))?.changes).toHaveLength(2);
    expect(b.lock.forNew()?.head).toEqual(page.forNew()?.head);
  });

  it('keeps its pass beside its history, whatever another tab writes as it is settled', async () => {
    const { b, phone, all } = await locked();
    const other = b.page();
    await other.look(all);
    const keep = b.store.keepChain;
    // The other tab's touch ends here, on the history from before.
    b.store.keepChain = async (...x) => {
      b.store.keepChain = keep;
      await other.unlock(phone);
      return keep(...x);
    };
    expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    expect(b.lock.view.state).toBe('open');
    const next = b.page();
    await next.look(all);
    expect(next.view.state).toBe('open');
  });

  it.each(['this one', 'one made on it'])(
    'keeps its pass where another tab has the history up to %s first, and not the pass',
    async (which) => {
      const { b, cp, phone, all } = await locked();
      const other = b.page();
      await other.look(all);
      const c = new Browser(cp);
      await stop(c.lock.heed('mch_1', 'pass_required'));
      b.here();
      const settled = async () => {
        if (which === 'one made on it') {
          c.here();
          expect(await c.lock.unlock(phone)).toBe('done');
          const { passkey } = await anotherPasskey(c, new FakeAuthenticator());
          expect(await c.lock.change({ add: passkey, name: '' }, phone, all)).toBe('done');
          b.here();
        }
        await other.look(all);
      };
      const { keepChain, keepMe } = b.store;
      const first =
        <A extends unknown[], T>(run: (...a: A) => Promise<T>) =>
        async (...a: A) => {
          Object.assign(b.store, { keepChain, keepMe });
          await settled();
          return run(...a);
        };
      Object.assign(b.store, { keepChain: first(keepChain), keepMe: first(keepMe) });
      expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
      expect((await b.store.chain('u_1'))?.changes).toHaveLength(which === 'this one' ? 1 : 2);
      expect(b.lock.view.state).toBe('open');
      const next = b.page();
      await next.look(all);
      expect(next.view.state).toBe('open');
    },
  );

  it.each(['this one', 'one made on it'])(
    'leaves the newer pass of another tab that has the history up to %s first',
    async (which) => {
      const { b, cp, phone, all } = await locked();
      const other = b.page();
      await other.look(all);
      const c = new Browser(cp);
      await stop(c.lock.heed('mch_1', 'pass_required'));
      b.here();
      const keep = b.store.keepChain;
      let newer: Me | null = null;
      b.store.keepChain = async (...x) => {
        b.store.keepChain = keep;
        if (which === 'one made on it') {
          c.here();
          expect(await c.lock.unlock(phone)).toBe('done');
          const { passkey } = await anotherPasskey(c, new FakeAuthenticator());
          expect(await c.lock.change({ add: passkey, name: '' }, phone, all)).toBe('done');
          b.here();
        }
        await other.look(all);
        now += 100;
        expect(await other.unlock(phone)).toBe('done');
        newer = await b.store.me('u_1');
        return keep(...x);
      };
      expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
      expect((await b.store.me('u_1'))?.pass).toEqual(must<Me>(newer).pass);
      expect(b.lock.view.until).toBe(other.view.until);
      const next = b.page();
      await next.look(all);
      expect(next.view.state).toBe('open');
    },
  );

  it('that another ended before it was settled leaves the pass another tab made since', async () => {
    const { b, cp, phone, all } = await locked();
    const other = b.page();
    await other.look(all);
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_1', 'pass_required'));
    expect(await c.lock.unlock(phone)).toBe('done');
    b.here();
    // The machine takes it, and its answer is lost.
    const relay = cp.relay;
    cp.relay = (r, q) => (handed(q) ? [] : [r]);
    const { createLock } = cp.api;
    cp.api.createLock = async (q) => {
      const r = await createLock(q);
      if (!handed(q)) return r;
      await vi.waitFor(() => expect(cp.machines.get('mch_1')?.chain?.changes).toHaveLength(1));
      throw new Error('lost');
    };
    expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    expect(b.lock.view.pending).toBe('signOut');
    cp.api.createLock = createLock;
    cp.relay = relay;
    c.here();
    await c.lock.look(all);
    expect(await c.lock.unlock(phone)).toBe('done');
    expect(await c.lock.change({ signOut: true }, phone, all)).toBe('done');
    b.here();
    const keep = b.store.keepChain;
    b.store.keepChain = async (...x) => {
      b.store.keepChain = keep;
      await other.look(all);
      expect(await other.unlock(phone)).toBe('done');
      return keep(...x);
    };
    await b.lock.look(all);
    expect(b.lock.view.state).toBe('open');
    const next = b.page();
    await next.look(all);
    expect(next.view.state).toBe('open');
  });

  it.each(['before it is settled', 'as it is settled, where another tab was further'])(
    'keeps no pass once the browser is signed out %s',
    async (when) => {
      const { b, cp, phone, all } = await locked();
      const other = b.page();
      await other.look(all);
      const c = new Browser(cp);
      await stop(c.lock.heed('mch_1', 'pass_required'));
      b.here();
      const keep = b.store.keepChain;
      if (when === 'before it is settled')
        cp.relay = async (r, q) => {
          if (handed(q)) await forgetPasses(b.store);
          return [r];
        };
      else
        b.store.keepChain = async (...x) => {
          b.store.keepChain = keep;
          c.here();
          expect(await c.lock.unlock(phone)).toBe('done');
          const { passkey } = await anotherPasskey(c, new FakeAuthenticator());
          expect(await c.lock.change({ add: passkey, name: '' }, phone, all)).toBe('done');
          b.here();
          await other.look(all);
          await forgetPasses(b.store);
          return keep(...x);
        };
      expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
      expect((await b.store.me('u_1'))?.pass).toBeUndefined();
      expect(b.lock.view.machines.get('mch_1')?.stands).toBe('locked');
      expect(b.lock.view.state).toBe('locked');
    },
  );

  it('that another tab signs while this one reads the store is not taken for one that is over', async () => {
    const { b, cp, phone, all } = await locked();
    const read = b.store.chain;
    const page = b.page();
    await page.look(all);
    // This tab has read the history when the other goes on, and reads the rest after that.
    b.store.chain = async (a) => {
      const c = await read(a);
      b.store.chain = read;
      expect(await page.change({ signOut: true }, phone, all)).toBe('done');
      cp.drop = handed;
      expect(await page.change({ signOut: true }, phone, all)).toBe('done');
      return c;
    };
    const late = b.page();
    await vi.waitFor(() => expect(late.view.kept).toBe('known'));
    expect(await b.store.pending('u_1')).not.toBeNull();
    expect(late.view.lost).toBeNull();
  });

  it('that another browser was faster than is not called done', async () => {
    const { b, cp, m, all, phone } = await locked();
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_1', 'pass_required'));
    expect(await c.lock.unlock(phone)).toBe('done');
    b.here();
    const touch: FakeAuthenticator['touch'] = async (o) => {
      c.here();
      expect(await c.lock.change({ signOut: true }, phone, all)).toBe('done');
      b.here();
      return phone.touch(o);
    };
    expect(await b.lock.change({ off: true }, { touch }, all)).toBe('lost');
    expect(b.lock.view).toMatchObject({ lost: 'off', pending: null });
    expect(m.state).toBe('on');
  });

  it('waits for one that another tab signed, and does not take its place', async () => {
    const { b, cp, all, phone } = await locked();
    const other = b.page();
    await other.look(all);
    cp.drop = handed;
    let theirs: Uint8Array | null = null;
    const touch: FakeAuthenticator['touch'] = async (o) => {
      expect(await other.change({ signOut: true }, phone, all)).toBe('done');
      theirs = await b.store.pending('u_1');
      return phone.touch(o);
    };
    expect(await b.lock.change({ off: true }, { touch }, all)).toBe('pending');
    expect(theirs).not.toBeNull();
    expect(await b.store.pending('u_1')).toEqual(theirs);
    expect(b.lock.view.pending).toBe('signOut');
  });

  it('that lost its place says so', async () => {
    const { b, cp, all, phone } = await locked();
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_1', 'pass_required'));
    await c.lock.unlock(phone);
    b.here();
    cp.drop = handed;
    await b.lock.change({ signOut: true }, phone, all);
    cp.drop = () => false;
    c.here();
    expect(await c.lock.change({ signOut: true }, phone, all)).toBe('done');
    b.here();
    expect(await stop(b.lock.taken('mch_1'))).toBe('none');
    expect(b.lock.view).toMatchObject({ pending: null, lost: 'signOut' });
    // Its old pass went with the epoch.
    expect(b.lock.view.state).toBe('locked');
  });

  it('that removes a passkey keeps naming a machine that was away, also when another answers for it', async () => {
    const { b, cp, m, phone } = await locked('mch_1', 'mch_2');
    const { passkey } = await anotherPasskey(b);
    const all = listed('mch_1', 'mch_2');
    expect(await b.lock.change({ add: passkey, name: '' }, phone, all)).toBe('done');
    cp.machines.delete('mch_1');
    expect(await b.lock.change({ remove: passkey.credentialId }, phone, listed('mch_2'))).toBe('done');
    const liar = await LockedMachine.make('mch_1');
    cp.machines.set('mch_1', liar);
    await b.lock.look(all);
    await vi.waitFor(() => expect(b.lock.view.machines.get('mch_1')?.stands).toBe('changed'));
    expect(b.lock.view.machines.get('mch_1')?.behind).toBe(true);
    const gone = b.lock.view.passkeys.find((p) => same(p.credentialId, passkey.credentialId));
    expect(gone).toMatchObject({ state: 'removed', acceptedBy: ['mch_1'] });
    expect(m.chain?.state.passkeys).toHaveLength(2);
  });

  it('reaches a machine that was away, which would still take the removed passkey until then', async () => {
    const { b, cp, machines, all, phone } = await locked('mch_1', 'mch_2');
    const { passkey } = await anotherPasskey(b);
    await b.lock.change({ add: passkey, name: '' }, phone, all);
    const away = machines[1];
    if (away === undefined) throw new Error('no machine');
    cp.machines.delete('mch_2');
    const gone = vi.fn();
    const lock = b.page({ gone });
    lock.online(all);
    expect(await lock.change({ remove: passkey.credentialId }, phone, listed('mch_1'))).toBe('done');
    expect(gone).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(lock.view.machines.get('mch_2')).toMatchObject({
        stands: 'offline',
        behind: true,
        stuck: false,
      }),
    );
    expect(lock.view.passkeys.find((p) => p.state === 'removed')?.acceptedBy).toEqual(['mch_2']);
    cp.machines.set('mch_2', away);
    expect(await stop(lock.heed('mch_2', 'machine_behind'))).toBe('none');
    expect(away.chain?.state.passkeys).toHaveLength(1);
    expect(lock.view.passkeys).toHaveLength(1);
    await vi.waitFor(() => expect(gone).toHaveBeenCalledExactlyOnceWith(passkey.credentialId));
  });

  it('that removes a passkey names a machine that took another Change instead, for it may still take it', async () => {
    const { b, cp, machines, all, phone } = await locked('mch_1', 'mch_2');
    const { passkey } = await anotherPasskey(b);
    expect(await b.lock.change({ add: passkey, name: '' }, phone, all)).toBe('done');
    const [one, two] = machines;
    if (one === undefined || two === undefined) throw new Error('no machines');
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_1', 'pass_required'));
    expect(await c.lock.unlock(phone)).toBe('done');
    // Each browser reaches one machine only, and both sign.
    cp.machines.delete('mch_1');
    await c.lock.change({ signOut: true }, phone, listed('mch_2'));
    b.here();
    cp.machines.set('mch_1', one).delete('mch_2');
    expect(await b.lock.change({ remove: passkey.credentialId }, phone, listed('mch_1'))).toBe('done');
    cp.machines.set('mch_2', two);
    await b.lock.look(all);
    await vi.waitFor(() => expect(where(b.lock, 'mch_2')).toBe('behind'));
    expect(two.chain?.state.passkeys).toHaveLength(2);
    await vi.waitFor(() =>
      expect(b.lock.view.machines.get('mch_2')).toMatchObject({ stands: 'locked', stuck: true }),
    );
    const gone = b.lock.view.passkeys.find((p) => same(p.credentialId, passkey.credentialId));
    expect(gone).toMatchObject({ state: 'removed', acceptedBy: ['mch_2'] });
    expect(await stop(b.lock.heed('mch_2', 'machine_behind'))).toBe('stuck');
  });

  it('made while another browser made one elsewhere splits the machines, and every passkey that opens one is named', async () => {
    const { b, cp, machines, phone } = await locked('mch_1', 'mch_2');
    const [one, two] = machines;
    if (one === undefined || two === undefined) throw new Error('no machines');
    const all = listed('mch_1', 'mch_2');
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_2', 'pass_required'));
    expect(await c.lock.unlock(phone)).toBe('done');
    // As a thief would: one more passkey, on the machine the owner's browser cannot reach.
    cp.machines.delete('mch_1');
    const theirs = await anotherPasskey(c);
    expect(await c.lock.change({ add: theirs.passkey, name: '' }, phone, listed('mch_2'))).toBe('done');
    b.here();
    cp.machines.set('mch_1', one).delete('mch_2');
    const ours = await anotherPasskey(b);
    expect(await b.lock.change({ add: ours.passkey, name: '' }, phone, listed('mch_1'))).toBe('done');
    cp.machines.set('mch_2', two);
    await b.lock.look(all);
    const apart = (l: LockKeeper) =>
      l.view.passkeys.find((p) => same(p.credentialId, theirs.passkey.credentialId));
    await vi.waitFor(() => expect(apart(b.lock)).toMatchObject({ state: 'apart', acceptedBy: ['mch_2'] }));
    expect(b.lock.view.machines.get('mch_2')).toMatchObject({ stuck: true, split: true, unread: false });
    expect(b.lock.view.machines.get('mch_1')).toMatchObject({ stuck: false, split: false });

    // The sides are never mixed: a removal goes to the machine that agrees and not to the other.
    const [had] = two.chain?.heads.slice(-1) ?? [];
    expect(await b.lock.change({ remove: ours.passkey.credentialId }, phone, all)).toBe('done');
    expect(one.chain?.state.passkeys).toHaveLength(1);
    expect(two.chain?.heads.at(-1)).toEqual(had);
    expect(b.lock.view.passkeys.filter((p) => p.state === 'in')).toHaveLength(1);
    // Still so in the next page, with that machine away.
    cp.machines.delete('mch_2');
    const next = b.page();
    await next.look(listed('mch_1'));
    expect(apart(next)).toMatchObject({ state: 'apart', acceptedBy: ['mch_2'] });
  });

  it('a machine on another state whose history cannot be read is not said to be split', async () => {
    const { b, cp, machines, phone } = await locked('mch_1', 'mch_2');
    const [one, two] = machines;
    if (one === undefined || two === undefined) throw new Error('no machines');
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_2', 'pass_required'));
    expect(await c.lock.unlock(phone)).toBe('done');
    cp.machines.delete('mch_1');
    expect(await c.lock.change({ signOut: true }, phone, listed('mch_2'))).toBe('done');
    b.here();
    cp.machines.set('mch_1', one).delete('mch_2');
    expect(await b.lock.change({ signOut: true }, phone, listed('mch_1'))).toBe('done');
    const whole = two.report.bind(two);
    two.report = (from) => {
      const r: Partial<LockReport> = { ...whole(from) };
      delete r.genesis;
      return r as LockReport;
    };
    cp.machines.set('mch_2', two);
    await b.lock.look(listed('mch_1', 'mch_2'));
    await vi.waitFor(() =>
      expect(b.lock.view.machines.get('mch_2')).toMatchObject({ split: false, unread: true }),
    );
  });

  it('is not told apart by a machine that the control plane made up, whatever head it signs for', async () => {
    const { b, cp, m } = await locked('mch_1');
    const fake = await LockedMachine.make('mch_fake');
    const report = {
      state: 'on',
      key: encodeBase64Url(fake.lockKey),
      lock_id: encodeBase64Url(there(m.chain).state.lockId),
      head: encodeBase64Url(new Uint8Array(32).fill(9)),
      seq: 2,
      changes: [],
    };
    fake.report = () => report as unknown as LockReport;
    cp.machines.set('mch_fake', fake);
    b.lock.online(listed('mch_fake'));
    await vi.waitFor(() =>
      expect(b.lock.view.machines.get('mch_fake')).toMatchObject({
        stuck: true,
        split: false,
        unread: true,
        branch: null,
      }),
    );
    expect(stopText('stuck', b.lock.view, 'mch_fake')).toBe("This machine's passkeys could not be checked.");
  });

  it('tells both sides of a split, and of the good machine only that it differs', async () => {
    const { b, cp, machines, phone } = await locked('mch_good', 'mch_bad');
    const [good, bad] = [there(machines[0]), there(machines[1])];
    const stolen = await anotherPasskey(b);
    expect(await b.lock.change({ add: stolen.passkey, name: '' }, phone, listed('mch_good', 'mch_bad'))).toBe(
      'done',
    );
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_bad', 'pass_required'));
    expect(await c.lock.unlock(phone)).toBe('done');
    b.here();
    cp.machines.delete('mch_bad');
    const gone = { remove: stolen.passkey.credentialId };
    expect(await b.lock.change(gone, phone, listed('mch_good'))).toBe('done');
    const theirs = await anotherPasskey(b);
    await signed(bad, [...there(bad.chain).state.passkeys, theirs.passkey], stolen.phone);
    cp.machines.set('mch_bad', bad);
    c.here();
    await c.lock.look(listed('mch_bad'));
    expect(await stop(c.lock.heed('mch_good', 'machine_behind'))).toBe('stuck');
    const { machines: seen } = c.lock.view;
    expect(seen.get('mch_bad')).toMatchObject({ split: false, branch: null });
    expect(seen.get('mch_good')?.branch?.passkeys).toEqual(there(good.chain).state.passkeys);
    expect(stopText('stuck', c.lock.view, 'mch_good')).toBe(
      'This machine has different passkeys than this browser. Compare them in Settings.',
    );
  });

  it('that gives the ID of a passkey another key is another passkey, and is listed', async () => {
    const { b, cp, machines, phone } = await locked('mch_1', 'mch_2');
    const two = there(machines[1]);
    const stolen = await anotherPasskey(b);
    expect(await b.lock.change({ add: stolen.passkey, name: '' }, phone, listed('mch_1', 'mch_2'))).toBe(
      'done',
    );
    cp.machines.delete('mch_2');
    expect(await b.lock.change({ remove: stolen.passkey.credentialId }, phone, listed('mch_1'))).toBe('done');
    const evil = new FakeAuthenticator();
    evil.credentialId.set(phone.credentialId);
    const key = createdPasskey(await evil.create(b.lock.newPasskey('Lem')), now);
    await signed(two, [stolen.passkey, key], stolen.phone);
    cp.machines.set('mch_2', two);
    await b.lock.look(listed('mch_1', 'mch_2'));
    await vi.waitFor(() => expect(b.lock.view.machines.get('mch_2')?.split).toBe(true));
    const listedAs = b.lock.view.passkeys.find((p) => same(p.publicKey, key.publicKey));
    expect(listedAs).toMatchObject({ state: 'apart', acceptedBy: ['mch_2'] });
  });

  it('that this browser forgot leaves the machine that has it ahead, not split', async () => {
    const { b, cp, machines, phone } = await locked('mch_1', 'mch_2');
    cp.machines.delete('mch_1');
    const { passkey } = await anotherPasskey(b);
    expect(await b.lock.change({ add: passkey, name: '' }, phone, listed('mch_2'))).toBe('done');
    b.store.loseChain('u_1');
    await stop(b.page().heed('mch_2', 'pass_required'));
    cp.machines.set('mch_1', there(machines[0])).delete('mch_2');
    const page = b.page();
    await stop(page.heed('mch_1', 'pass_required'));
    expect(await page.unlock(phone)).toBe('done');
    expect(page.view.machines.get('mch_2')).toMatchObject({ split: false, unread: true });
  });

  it.each([
    ['cut short', { changes: [] }],
    ['another than it signed for', { head: encodeBase64Url(new Uint8Array(32).fill(7)) }],
  ])('of a history that is %s: no split, and nothing of it is shown', async (_, lie) => {
    const { b, cp, machines, phone } = await locked('mch_1', 'mch_2');
    const two = there(machines[1]);
    const { passkey } = await anotherPasskey(b);
    await signed(two, [...there(two.chain).state.passkeys, passkey], phone);
    cp.machines.delete('mch_2');
    expect(await b.lock.change({ signOut: true }, phone, listed('mch_1'))).toBe('done');
    const whole = two.report.bind(two);
    two.report = (from) => ({ ...whole(from), ...lie }) as LockReport;
    cp.machines.set('mch_2', two);
    expect(await stop(b.lock.heed('mch_2', 'machine_behind'))).toBe('stuck');
    expect(b.lock.view.machines.get('mch_2')).toMatchObject({ split: false, unread: true, branch: null });
    expect(b.lock.view.passkeys.some((p) => same(p.credentialId, passkey.credentialId))).toBe(false);
  });

  it('that only the other side has never goes to a machine that is added again on this one', async () => {
    const { b, cp, machines, phone } = await locked('mch_1', 'mch_2');
    const [one, two] = [there(machines[0]), there(machines[1])];
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_2', 'pass_required'));
    expect(await c.lock.unlock(phone)).toBe('done');
    cp.machines.delete('mch_1');
    expect(await c.lock.change({ signOut: true }, phone, listed('mch_2'))).toBe('done');
    b.here();
    cp.machines.set('mch_1', one).delete('mch_2');
    expect(await b.lock.change({ signOut: true }, phone, listed('mch_1'))).toBe('done');
    const again = await LockedMachine.make('mch_3');
    const { id, head } = there(b.lock.forNew());
    await again.join(id, head);
    cp.machines.set('mch_2', two).set('mch_3', again);
    c.here();
    const take = vi.spyOn(again, 'take');
    await c.lock.look(listed('mch_3'));
    await quiet();
    expect(take).not.toHaveBeenCalled();
    b.here();
    await b.lock.look(listed('mch_3'));
    await vi.waitFor(() => expect(again.state).toBe('on'));
    expect(again.chain?.heads.at(-1)).toEqual(head);
  });

  it('of more than one part reaches a machine that is added, which keeps none before it has them all', async () => {
    const { b, cp, m, phone } = await locked('mch_1');
    // A few Changes of this size fill a part.
    const more = await Promise.all(Array.from({ length: 7 }, () => anotherPasskey(b)));
    const long = more.map(({ passkey }) => ({
      ...passkey,
      credentialId: crypto.getRandomValues(new Uint8Array(1000)),
    }));
    await signed(m, [...there(m.chain).state.passkeys, ...long], phone, 6);
    await b.lock.look(listed('mch_1'));
    const added = await LockedMachine.make('mch_2');
    const { id, head } = there(b.lock.forNew());
    await added.join(id, head);
    cp.machines.set('mch_2', added);
    const answers: unknown[] = [];
    const take = added.take.bind(added);
    added.take = async (t) => {
      const refused = await take(t);
      answers.push([t.first !== undefined, added.chain === null, refused]);
      return refused;
    };
    await b.lock.look(listed('mch_2'));
    await quiet();
    expect(added.state).toBe('on');
    expect(added.chain?.heads.at(-1)).toEqual(head);
    expect(answers[0]).toEqual([true, true, 'gap']);
    expect(answers.at(-1)).toEqual([false, false, undefined]);
  });

  it('that a machine is behind by, in many parts, never looks like a split on the way', async () => {
    const { b, cp, machines, phone, all } = await locked('mch_1', 'mch_2');
    const two = there(machines[1]);
    for (const m of machines) m.part = 1;
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_1', 'pass_required'));
    expect(await c.lock.unlock(phone)).toBe('done');
    b.here();
    cp.machines.delete('mch_2');
    for (let i = 0; i < 4; i++)
      expect(await b.lock.change({ signOut: true }, phone, listed('mch_1'))).toBe('done');
    cp.machines.set('mch_2', two);
    const split: string[] = [];
    for (const { lock } of [b, c])
      lock.subscribe(() =>
        split.push(...[...lock.view.machines].filter(([, m]) => m.split).map(([id]) => id)),
      );
    c.here();
    await Promise.all([c.lock.look(all), c.lock.look([...all].reverse())]);
    b.here();
    await b.lock.look(all);
    await vi.waitFor(() => expect(two.chain?.changes).toHaveLength(4));
    expect(split).toEqual([]);
  });

  it('that a machine was off for leaves it behind, not split', async () => {
    const { b, cp, machines, phone } = await locked('mch_1', 'mch_2');
    const two = machines[1];
    if (two === undefined) throw new Error('no machine');
    cp.machines.delete('mch_2');
    const { passkey } = await anotherPasskey(b);
    expect(await b.lock.change({ add: passkey, name: '' }, phone, listed('mch_1'))).toBe('done');
    expect(b.lock.view.machines.get('mch_2')).toMatchObject({ behind: true, stuck: false, split: false });
    cp.machines.set('mch_2', two);
    await b.lock.look(listed('mch_1', 'mch_2'));
    await vi.waitFor(() => expect(two.chain?.state.passkeys).toHaveLength(2));
  });

  it('that removes a passkey names a listed machine that was never heard here, for it may still take it', async () => {
    const { b, cp, machines, all, phone } = await locked('mch_1', 'mch_2');
    const { passkey } = await anotherPasskey(b);
    expect(await b.lock.change({ add: passkey, name: '' }, phone, all)).toBe('done');
    const two = machines[1];
    if (two === undefined) throw new Error('no machine');
    cp.machines.delete('mch_2');
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_1', 'pass_required'));
    expect(await c.lock.unlock(phone)).toBe('done');
    const list = [...listed('mch_1'), { machine_id: 'mch_2', online: false } as unknown as MachineSummary];
    c.lock.online(list);
    expect(await c.lock.change({ remove: passkey.credentialId }, phone, list)).toBe('done');
    const gone = () => c.lock.view.passkeys.find((p) => same(p.credentialId, passkey.credentialId));
    expect(two.chain?.state.passkeys).toHaveLength(2);
    expect(gone()).toMatchObject({ state: 'removed', acceptedBy: ['mch_2'] });
    cp.machines.set('mch_2', two);
    c.lock.online(all);
    await vi.waitFor(() => expect(gone()).toBeUndefined());
    expect(two.chain?.state.passkeys).toHaveLength(1);
    // One too old for Lock takes no passkey at all.
    cp.refuse = (q) => (q.machine_id === 'mch_3' ? 'engine_outdated' : null);
    c.lock.online([...all, ...listed('mch_3')]);
    await vi.waitFor(() => expect(where(c.lock, 'mch_3')).toBe('unlocked'));
    expect(gone()).toBeUndefined();
  });

  it('that removes a passkey names every machine that may still take it', async () => {
    const { b, cp, all, phone } = await locked('mch_1', 'mch_2', 'mch_3');
    const { passkey } = await anotherPasskey(b);
    expect(await b.lock.change({ add: passkey, name: '' }, phone, all)).toBe('done');
    b.lock.online(all);
    await b.lock.look(all);
    cp.machines.delete('mch_2');
    cp.machines.delete('mch_3');
    expect(await b.lock.change({ remove: passkey.credentialId }, phone, all)).toBe('done');
    const gone = b.lock.view.passkeys.find((p) => same(p.credentialId, passkey.credentialId));
    expect(gone?.state).toBe('removed');
    expect([...(gone?.acceptedBy ?? [])].sort()).toEqual(['mch_2', 'mch_3']);
  });

  it('is not waited for by an answer that was under way before', async () => {
    const { b, cp, m, all } = await locked();
    m.shares = [given];
    let held = false;
    let pass = () => {};
    const passed = new Promise<void>((resolve) => (pass = resolve));
    cp.relay = async (r) => {
      if (!held) {
        held = true;
        await passed;
      }
      return [r];
    };
    const look = b.lock.look(all);
    await vi.waitFor(() => expect(held).toBe(true));
    m.shares = [{ ...given, ended: true }];
    const taken = b.lock.taken('mch_1');
    pass();
    await Promise.all([look, taken]);
    expect(b.lock.view.machines.get('mch_1')?.shares).toMatchObject([{ ended: true }]);
  });

  it('whose answer is lost is no reason to send a person to the machine', async () => {
    const { b, cp, all, phone } = await locked();
    cp.drop = handed;
    expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_1', 'pass_required'));
    expect(await c.lock.unlock(phone)).toBe('done');
    const late = await LockedMachine.make('mch_2');
    const lock = b.lock.view;
    expect(lock.pending).toBe('signOut');
    cp.machines.set('mch_2', late);
    const at = c.lock.forNew();
    if (at === null) throw new Error('no lock');
    await late.join(at.id, at.head);
    expect(await stop(c.lock.heed('mch_2', 'machine_behind'))).toBe('silent');
  });

  it('removes a passkey only by one that stays, asked for by name', async () => {
    const { b, all, phone } = await locked();
    const only = b.lock.view.passkeys[0]?.credentialId ?? new Uint8Array();
    expect(await b.lock.change({ remove: only }, phone, all)).toBe('no-passkey-stays');
    expect(phone.touches).toBe(1);
  });

  it('turns Lock off, and the page then asks nothing more', async () => {
    const { b, m, all, phone } = await locked();
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    expect(m.state).toBe('off');
    expect(b.lock.view).toMatchObject({ state: 'off', kept: 'known' });
    expect(await b.lock.machine('mch_1', null)).toBeNull();
    const { pub } = await newTabKey();
    expect(await b.lock.delegate({ machineId: 'mch_1', resource: 'trm_1' }, pub)).toBe('off');
    expect(await b.lock.turnOn(new FakeAuthenticator(), 'Lem', all, (again) => again())).toHaveProperty(
      'locked',
    );
    expect(m.chain?.state.locked).toBe(true);
  });
});

describe('a lock that was taken off at the machines', () => {
  it.each(['one', 'another'] as const)(
    'lets a pane that waits for a touch go on, in %s browser, by the word of its own machine only',
    async (which) => {
      const { b, cp, machines, all } = await locked('mch_1', 'mch_2');
      now += which === 'one' ? MAX_LIFE + 1000 : 0;
      const page = which === 'one' ? b.page() : new Browser(cp).lock;
      const pane = forMachine(page, 'mch_1');
      expect(await stop(pane.refused('pass_required'))).toBe('unlock');
      let n = 0;
      pane.changed?.('unlock', () => n++);
      const [one, two] = machines;
      if (one === undefined || two === undefined) throw new Error('no machines');
      await two.unlock();
      await page.look(all);
      expect(n).toBe(0);
      await one.unlock();
      await page.look(all);
      expect(n).toBe(1);
      expect(await stop(pane.before?.() ?? Promise.resolve())).toBe('none');
      expect(await stop(pane.refused('pass_required'))).toBe('none');
    },
  );

  it.each(['by hand', 'by a Change of another browser'] as const)(
    '%s: a browser that was only ever refused has none once each that showed it has signed so, and can turn on another',
    async (how) => {
      const { b, cp, machines, all, phone } = await locked('mch_1', 'mch_2');
      const [one, two] = machines;
      if (one === undefined || two === undefined) throw new Error('no machines');
      const fresh = new Browser(cp);
      const page = fresh.lock;
      expect(await page.look(all)).toBe('locked');
      if (how === 'by hand') {
        await one.unlock();
        expect(await page.look(all)).toBe('locked');
        expect(page.view).toMatchObject({ state: 'locked', kept: 'known' });
        await two.unlock();
      } else {
        b.here();
        expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
        fresh.here();
      }
      expect(await page.look(all)).toBe('none');
      expect(page.view).toMatchObject({ state: 'off', kept: 'none' });
      expect(await page.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toMatchObject({
        locked: ['mch_1', 'mch_2'],
      });
    },
  );

  it('still is there for a browser that was only ever refused, by the word of another key or by silence', async () => {
    const { cp, all } = await locked('mch_1');
    const page = new Browser(cp).lock;
    expect(await page.look(all)).toBe('locked');
    cp.machines.delete('mch_1');
    await page.look(all);
    expect(page.view.state).toBe('locked');
    cp.machines.set('mch_1', await LockedMachine.make('mch_1'));
    expect(await page.look(all)).toBe('locked');
    expect(page.view.state).toBe('locked');
  });

  it.each(['unreadable', 'unwritable', 'joining'] as const)(
    'still is there for a browser that was only ever refused, by a machine that signs %s',
    async (state) => {
      const { cp, m, all } = await locked('mch_1');
      const page = new Browser(cp).lock;
      await page.look(all);
      m.state = state;
      m.chain = null;
      await page.look(all);
      expect(page.view.state).toBe('locked');
    },
  );

  it('gives way to another lock of the same machine, which the next touch opens', async () => {
    const { cp, m, all } = await locked('mch_1');
    const page = new Browser(cp).lock;
    await page.look(all);
    const theirs = await makeLock({ now });
    await m.lock(theirs.lockId, theirs.history);
    expect(await page.look(all)).toBe('locked');
    expect(await page.unlock(theirs.phone)).toBe('done');
  });

  it('is not off by another key where this browser lost what it kept and has met the machine since', async () => {
    const { b, cp, all } = await locked();
    const page = b.page({ store: new MemoryLockStore() });
    await page.look(all);
    cp.machines.set('mch_1', await LockedMachine.make('mch_1'));
    expect(await stop(page.heed('mch_1', 'pass_required'))).toBe('unlock');
  });

  it('is not off by the word of another key than the machine has, nor by an old word of its own', async () => {
    const { b, cp, m, all } = await locked();
    now += MAX_LIFE + 1000;
    const page = b.page();
    const pane = forMachine(page, 'mch_1');
    expect(await stop(pane.refused('pass_required'))).toBe('unlock');
    let n = 0;
    pane.changed?.('unlock', () => n++);
    cp.machines.set('mch_1', await LockedMachine.make('mch_1'));
    await page.look(all);
    expect(n).toBe(0);
    await m.unlock();
    cp.machines.delete('mch_1');
    await page.look(all);
    expect(n).toBe(0);
  });

  it('is over once the last of them has signed it, and none that is only silent counts', async () => {
    const { b, cp, machines, all, phone } = await locked('mch_1', 'mch_2');
    const [one, two] = machines;
    if (one === undefined || two === undefined) throw new Error('no machines');
    await one.unlock();
    cp.machines.delete('mch_2');
    await b.lock.look(all);
    expect(b.lock.view.state).toBe('open');
    expect(b.lock.forNew()).not.toBeNull();
    await two.unlock();
    cp.machines.set('mch_2', two);
    await b.lock.look(all);
    await vi.waitFor(() => expect(b.lock.view).toMatchObject({ state: 'off', until: null, pending: null }));
    // A machine that is added now would come under a lock that may have no passkey left.
    expect(b.lock.forNew()).toBeNull();
    expect(await b.lock.change({ off: true }, phone, all)).toBe('needs-unlock');
    now += MAX_LIFE + 1000;
    const later = b.page();
    await later.look(all);
    expect(later.view.state).toBe('off');
    const on = await later.turnOn(new FakeAuthenticator(), 'Lem', all, go);
    expect(on).toMatchObject({ locked: ['mch_1', 'mch_2'] });
    expect(later.view.state).toBe('open');
  });

  it('takes the Change with it that was still on its way', async () => {
    const { b, cp, m, all, phone } = await locked();
    cp.drop = handed;
    expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    expect(b.lock.view.pending).toBe('signOut');
    cp.drop = () => false;
    await m.unlock();
    await b.lock.look(all);
    await b.lock.taken('mch_1');
    b.lock.online(all);
    expect(b.lock.view).toMatchObject({ state: 'off', pending: null, awaits: false });
  });

  it('is not over because no machine took it when it was made', async () => {
    const { cp, m } = await world();
    const b = new Browser(cp);
    m.start = () => Promise.resolve(false);
    const all = listed('mch_1');
    const on = await b.lock.turnOn(new FakeAuthenticator(), 'Lem', all, go);
    expect(on).toMatchObject({ notLocked: ['mch_1'] });
    await b.lock.look(all);
    expect(b.lock.view.state).toBe('open');
  });

  it('and made anew elsewhere asks for the passkey of the new one, whatever it is pressed for', async () => {
    const { b, cp, machines, all, phone } = await locked('mch_1', 'mch_2');
    const c = new Browser(cp);
    await c.lock.look(all);
    expect(await c.lock.unlock(phone)).toBe('done');
    for (const m of machines) await m.unlock();
    b.here();
    await b.lock.look(all);
    const next = new FakeAuthenticator();
    expect(await b.lock.turnOn(next, 'Lem', all, go)).toHaveProperty('locked');
    c.here();
    now += MAX_LIFE + 1000;
    const page = c.page();
    await page.look(all);
    for (const { id } of machines) await vi.waitFor(() => expect(where(page, id)).toBe('other'));
    expect(page.view.state).toBe('locked');
    expect(await page.unlock(next)).toBe('done');
    expect(page.view.state).toBe('open');
  });

  it('is not the one a machine showed before a Change that this browser has since', async () => {
    const { cp, all, phone, m } = await locked('mch_1', 'mch_2');
    const c = new Browser(cp);
    expect(await c.lock.look(all)).toBe('locked');
    await vi.waitFor(() => expect(c.lock.view.asking).toBe(false));
    expect(await c.lock.unlock(phone)).toBe('done');
    cp.machines.delete('mch_2');
    expect(await c.lock.change({ signOut: true }, phone, all)).toBe('done');
    now += MAX_LIFE + 1000;
    expect(await c.lock.unlock(phone, 'mch_2')).toBe('done');
    expect(c.lock.forNew()?.head).toEqual(m.chain?.heads.at(-1));
    expect(m.chain?.changes).toHaveLength(1);
  });

  it('and made anew at one machine is not gone over to while another has the one kept here', async () => {
    const { b, cp, machines, all, phone } = await locked('mch_1', 'mch_2');
    const [, two] = machines;
    if (two === undefined) throw new Error('no machine');
    await two.unlock();
    const c = new Browser(cp);
    expect(await c.lock.turnOn(new FakeAuthenticator(), 'Lem', listed('mch_2'), go)).toHaveProperty('locked');
    b.here();
    await b.lock.look(all);
    await vi.waitFor(() => expect(where(b.lock, 'mch_2')).toBe('other'));
    expect(await b.lock.unlock(phone)).toBe('done');
    expect(where(b.lock)).toBe('locked');
    expect(b.lock.view.state).toBe('open');
  });
});

describe('a lock nobody can open any more', () => {
  it('gives way to a new one when a machine that had it signed that it is off, and none says on', async () => {
    const { b, cp, machines, all, phone: lostOne } = await locked('mch_1', 'mch_2');
    const [one, two] = machines;
    const old = one?.chain?.state.lockId ?? new Uint8Array();
    await one?.unlock();
    await b.lock.look(all);
    expect(b.lock.view.mayRetire).toBe(false);
    const phone = new FakeAuthenticator();
    expect(await b.lock.turnOn(phone, 'Lem', all, (again) => again())).toBe('locked');
    // Silent is not off, and does not stand in the way: the screen names it.
    cp.machines.delete('mch_2');
    await b.lock.look(all);
    expect(b.lock.view.mayRetire).toBe(true);
    expect(where(b.lock, 'mch_2')).toBe('offline');
    // With nobody there it is not known whether the other still has it.
    b.lock.online([]);
    await vi.waitFor(() => expect(b.lock.view.mayRetire).toBe(false));
    await b.lock.look(all);
    expect(b.lock.view.mayRetire).toBe(true);
    const pins = await b.store.machines('u_1');
    expect(await b.lock.turnOn(phone, 'Lem', all, (again) => again())).toHaveProperty('locked');
    expect((await b.store.machines('u_1')).map((m) => m.machineKey)).toEqual(pins.map((m) => m.machineKey));
    expect((await b.store.ended('u_1')).map((c) => c.lockId)).toEqual([old]);
    // The old lock comes back with the machine that was away, and is not gone over to.
    if (two !== undefined) cp.machines.set('mch_2', two);
    expect(await stop(b.lock.heed('mch_2', 'pass_required'))).toBe('stuck');
    expect(b.lock.view.machines.get('mch_2')).toMatchObject({ stands: 'locked', other: false });
    const { touches } = lostOne;
    await b.lock.unlock(phone, 'mch_2');
    expect(lostOne.touches).toBe(touches);
    expect((await b.store.chain('u_1'))?.lockId).not.toEqual(old);
    // Taken off there by hand, it is locked again with one press.
    await two?.unlock();
    await b.lock.lockMachine('mch_2');
    expect(where(b.lock, 'mch_2')).toBe('locked');
  });
});

describe('two locks are never made where there is one', () => {
  it('though a machine that never had it is off, and the one that has it does not answer', async () => {
    const { b, cp } = await locked();
    cp.machines.delete('mch_1');
    cp.machines.set('mch_2', await LockedMachine.make('mch_2'));
    const all = listed('mch_1', 'mch_2');
    await b.lock.look(all);
    await vi.waitFor(() => expect(where(b.lock, 'mch_2')).toBe('unlocked'));
    expect(b.lock.view).toMatchObject({ state: 'open', mayRetire: false });
    expect(await b.lock.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toBe('locked');
  });

  it('though this browser knows an older one that is over', async () => {
    const { b, cp, m, all, phone } = await locked();
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    const c = new Browser(cp);
    expect(await c.lock.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toHaveProperty('locked');
    const id = m.chain?.state.lockId;
    b.here();
    expect(await b.lock.look(all)).toBe('locked');
    expect(where(b.lock)).toBe('other');
    expect(await b.lock.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toBe('locked');
    expect(m.chain?.state.lockId).toEqual(id);
  });

  it.each(['joining', 'unreadable', 'unwritable'] as const)(
    'though the one machine that answers is %s',
    async (state) => {
      const { cp, m, all } = await locked();
      if (m.chain === null) throw new Error('no chain');
      m.waits = { lockId: m.chain.state.lockId, head: m.chain.heads[0] ?? new Uint8Array() };
      if (state !== 'unwritable') m.chain = null;
      m.state = state;
      const c = new Browser(cp);
      expect(await c.lock.look(all)).toBe('locked');
      expect(await c.lock.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toBe('locked');
    },
  );

  it('though a machine that had the old one signed that it is off, while another has a newer', async () => {
    const { b, cp, machines, all } = await locked('mch_1', 'mch_2');
    for (const m of machines) await m.unlock();
    const c = new Browser(cp);
    expect(await c.lock.turnOn(new FakeAuthenticator(), 'Lem', listed('mch_2'), go)).toHaveProperty('locked');
    b.here();
    await b.lock.look(all);
    await vi.waitFor(() => expect(where(b.lock, 'mch_2')).toBe('other'));
    expect(b.lock.view.mayRetire).toBe(false);
    expect(await b.lock.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toBe('locked');
  });

  it('but nobody can keep a lost one in place by an "on" under another key than the machine has', async () => {
    const { b, cp, machines, all } = await locked('mch_1', 'mch_2');
    const [one] = machines;
    const chain = await b.store.chain('u_1');
    if (one === undefined || chain === null) throw new Error('no machine');
    await one.unlock();
    const liar = await LockedMachine.make('mch_2');
    await liar.lock(chain.lockId, chain);
    cp.machines.set('mch_2', liar);
    await b.lock.look(all);
    await vi.waitFor(() => expect(where(b.lock, 'mch_2')).toBe('changed'));
    expect(where(b.lock)).toBe('unlocked');
    expect(b.lock.view.mayRetire).toBe(true);
    expect(await b.lock.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toHaveProperty('locked');
  });

  it('and one that takes the place of a lost one takes no other key for a machine that has a pin', async () => {
    const { b, cp, machines, all } = await locked('mch_1', 'mch_2');
    const [one, two] = machines;
    if (one === undefined || two === undefined) throw new Error('no machines');
    await one.unlock();
    cp.machines.set('mch_2', await LockedMachine.make('mch_2', { keyVersion: 2 }));
    await b.lock.look(all);
    await vi.waitFor(() => expect(b.lock.view.mayRetire).toBe(true));
    expect(await b.lock.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toHaveProperty('locked');
    expect((await b.store.machine('u_1', 'mch_2'))?.machineKey).toEqual(two.machineKey);
  });

  it('though another tab makes it before the second touch, or during it', async () => {
    for (const when of ['before', 'during'] as const) {
      vi.stubGlobal('localStorage', memoryStorage());
      const { cp } = await world();
      const c = new Browser(cp);
      const other = c.page();
      const all = listed('mch_1');
      const phone = new FakeAuthenticator();
      const first = async () => {
        expect(await other.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toHaveProperty('locked');
      };
      const k = {
        create: phone.create,
        touch: async (o: PublicKeyCredentialRequestOptions) => {
          if (when === 'during') await first();
          return phone.touch(o);
        },
      };
      const out = await c.lock.turnOn(k, 'Lem', all, (again) => {
        void (when === 'before' ? first() : Promise.resolve()).then(() => again());
      });
      expect(out).toBe('locked');
      expect(phone.touches).toBe(when === 'before' ? 0 : 1);
      const stands = cp.machines.get('mch_1')?.chain?.state.lockId;
      expect((await c.store.chain('u_1'))?.lockId).toEqual(stands);
      expect(await c.store.ended('u_1')).toEqual([]);
      expect(c.names.keys.size).toBe(1);
    }
  });

  it('though another tab makes it at another machine while the passkey is made', async () => {
    const { cp } = await world('mch_1', 'mch_2');
    const c = new Browser(cp);
    const other = c.page();
    const phone = new FakeAuthenticator();
    const create: FakeAuthenticator['create'] = async (o) => {
      expect(await other.turnOn(new FakeAuthenticator(), 'Lem', listed('mch_2'), go)).toHaveProperty(
        'locked',
      );
      return phone.create(o);
    };
    const k = { create, touch: phone.touch };
    expect(await c.lock.turnOn(k, 'Lem', listed('mch_1'), go)).toBe('locked');
    expect(phone.touches).toBe(0);
  });

  it('though another browser makes it before the second press, once this page has heard of it', async () => {
    const { cp } = await world();
    const b = new Browser(cp);
    const all = listed('mch_1');
    const phone = new FakeAuthenticator();
    const elsewhere = async () => {
      expect(await new Browser(cp).lock.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toHaveProperty(
        'locked',
      );
      b.here();
      expect(await b.lock.look(all)).toBe('locked');
    };
    expect(await b.lock.turnOn(phone, 'Lem', all, (again) => void elsewhere().then(() => again()))).toBe(
      'locked',
    );
    expect(phone.touches).toBe(0);
  });

  it('nor one signed for that no machine can read any more once the passkey is made', async () => {
    const { cp, m } = await world();
    const b = new Browser(cp);
    const phone = new FakeAuthenticator();
    const create: FakeAuthenticator['create'] = (o) => {
      m.old = true;
      return phone.create(o);
    };
    const k = { create, touch: phone.touch };
    expect(await stop(b.lock.turnOn(k, 'Lem', listed('mch_1'), go))).toBe('old');
    expect(phone.touches).toBe(0);
  });

  it('nor is one that another tab joined during the touch for another given up for that', async () => {
    const { cp, phone } = await locked('mch_1');
    const theirs = await makeLock({ now });
    const m = await LockedMachine.make('mch_2');
    await m.lock(theirs.lockId, theirs.history);
    cp.machines.set('mch_2', m);
    const c = new Browser(cp);
    const other = c.page();
    await stop(c.lock.heed('mch_1', 'pass_required'));
    await stop(other.heed('mch_2', 'pass_required'));
    const touch: FakeAuthenticator['touch'] = async (o) => {
      expect(await other.unlock(theirs.phone)).toBe('done');
      c.store.wrote();
      await quiet();
      return phone.touch(o);
    };
    await c.lock.unlock({ touch });
    expect((await c.store.chain('u_1'))?.lockId).toEqual(theirs.lockId);
    expect(await c.store.ended('u_1')).toEqual([]);
  });

  it('nor signed for where the machine says nothing any more once the passkey is made', async () => {
    const { cp } = await world();
    const b = new Browser(cp);
    const all = listed('mch_1');
    const phone = new FakeAuthenticator();
    const create = (o: PublicKeyCredentialCreationOptions) => {
      cp.machines.delete('mch_1');
      return phone.create(o);
    };
    const k = { create, touch: (o: Parameters<FakeAuthenticator['touch']>[0]) => phone.touch(o) };
    expect(await b.lock.look(all)).toBe('none');
    expect(await b.lock.turnOn(k, 'Lem', all, go)).toBe('no-machine');
    expect(phone.touches).toBe(0);
    expect(b.lock.view.kept).toBe('none');
  });

  it('though another tab makes it during the second touch, and this one has heard of it', async () => {
    const { cp } = await world();
    const c = new Browser(cp);
    const other = c.page();
    const all = listed('mch_1');
    const phone = new FakeAuthenticator();
    let theirs: Uint8Array | undefined;
    const touch: FakeAuthenticator['touch'] = async (o) => {
      expect(await other.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toHaveProperty('locked');
      theirs = (await c.store.chain('u_1'))?.lockId;
      c.store.wrote();
      await vi.waitFor(() => expect(c.lock.view.kept).toBe('known'));
      return phone.touch(o);
    };
    const k = { create: (o: PublicKeyCredentialCreationOptions) => phone.create(o), touch };
    expect(await c.lock.turnOn(k, 'Lem', all, go)).toBe('locked');
    expect(theirs).toBeDefined();
    expect((await c.store.chain('u_1'))?.lockId).toEqual(theirs);
    expect(await c.store.ended('u_1')).toEqual([]);
  });

  it('though the one kept here is over and a machine has another since, silent or not', async () => {
    const { b, cp, phone, all } = await locked();
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    expect(b.lock.forNew()).toBeNull();
    const c = new Browser(cp);
    expect(await c.lock.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toHaveProperty('locked');
    b.here();
    expect(await b.lock.look(all)).toBe('locked');
    cp.machines.delete('mch_1');
    await b.lock.look(all);
    for (const page of [b.lock, b.page()]) {
      await vi.waitFor(() => expect(page.view).toMatchObject({ kept: 'known', state: 'locked' }));
      // A machine added now would be added without the lock.
      expect(() => page.forNew()).toThrow(LockStop);
    }
  });

  it('though the one kept here is over, but not for a machine that was away when it ended', async () => {
    const { b, cp, phone } = await locked('mch_1', 'mch_2');
    const m = cp.machines.get('mch_2');
    if (m === undefined) throw new Error('no machine');
    cp.machines.delete('mch_2');
    expect(await b.lock.change({ off: true }, phone, listed('mch_1', 'mch_2'))).toBe('done');
    await vi.waitFor(() => expect(b.lock.view.state).toBe('off'));
    expect(where(b.lock, 'mch_2')).toBe('behind');
    expect(b.lock.forNew()).toBeNull();
  });

  it('and one that never answers again is forgotten, or its lock joined, before a machine is added', async () => {
    const { b, cp, phone, all } = await locked();
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    const c = new Browser(cp);
    const other = new FakeAuthenticator();
    expect(await c.lock.turnOn(other, 'Lem', all, go)).toHaveProperty('locked');
    b.here();
    await b.lock.look(all);
    const joined = b.page();
    await vi.waitFor(() => expect(joined.view.kept).toBe('known'));
    await joined.look(all);
    expect(await joined.unlock(other, 'mch_1')).toBe('done');
    expect(joined.forNew()).not.toBeNull();
    joined.close();
    const { b: d, cp: cp2, phone: p2 } = await locked();
    expect(await d.lock.change({ off: true }, p2, all)).toBe('done');
    expect(await new Browser(cp2).lock.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toHaveProperty(
      'locked',
    );
    d.here();
    await d.lock.look(all);
    cp2.machines.delete('mch_1');
    expect(() => d.lock.forNew()).toThrow(LockStop);
    await d.lock.forget('mch_1');
    expect(d.lock.view.state).toBe('off');
    expect(d.lock.forNew()).toBeNull();
  });

  it('though the machine that has it came online after the first look', async () => {
    const { cp, machines } = await world('mch_1', 'mch_2');
    const late = machines[1];
    if (late === undefined) throw new Error('no machine');
    const b = new Browser(cp);
    expect(await b.lock.look(listed('mch_1'))).toBe('none');
    const theirs = await makeLock({ now });
    await late.lock(theirs.lockId, theirs.history);
    const phone = new FakeAuthenticator();
    expect(await b.lock.turnOn(phone, 'Lem', listed('mch_1', 'mch_2'), go)).toBe('locked');
    expect(phone.touches).toBe(0);
  });

  it('and a machine never met here that has one is gone over to by its passkey', async () => {
    const { b, cp, phone, all } = await locked();
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    cp.machines.set('mch_2', await LockedMachine.make('mch_2'));
    const c = new Browser(cp);
    const other = new FakeAuthenticator();
    expect(await c.lock.turnOn(other, 'Lem', listed('mch_2'), go)).toHaveProperty('locked');
    b.here();
    expect(b.lock.view.state).toBe('off');
    expect(await stop(b.lock.heed('mch_2', 'pass_required'))).toBe('unlock');
    expect(where(b.lock, 'mch_2')).toBe('other');
    expect(b.lock.view.state).toBe('locked');
    // Another passkey than the one that lock has does nothing.
    expect(await b.lock.unlock(phone, 'mch_2')).not.toBe('done');
    expect(b.lock.view.state).toBe('locked');
    // And where nothing says which machine it is for, it is found all the same.
    expect(await b.lock.unlock(other)).toBe('done');
    expect(b.lock.view.state).toBe('open');
    expect(where(b.lock, 'mch_2')).toBe('locked');
  });

  it('and one made beside it is gone over to for the machine that has it, though this browser is open', async () => {
    const { b, cp } = await locked();
    cp.machines.set('mch_2', await LockedMachine.make('mch_2'));
    const c = new Browser(cp);
    const other = new FakeAuthenticator();
    expect(await c.lock.turnOn(other, 'Lem', listed('mch_2'), go)).toHaveProperty('locked');
    b.here();
    const pane = forMachine(b.lock, 'mch_2');
    expect(await stop(pane.refused('pass_required'))).toBe('unlock');
    expect(b.lock.view.state).toBe('open');
    let again = 0;
    pane.changed?.('unlock', () => again++);
    // Open for its own lock, which is nothing to this machine.
    await b.lock.look(listed('mch_1', 'mch_2'));
    expect(again).toBe(0);
    expect(await b.lock.unlock(other, 'mch_2')).toBe('done');
    await vi.waitFor(() => expect(again).toBe(1));
    expect(where(b.lock, 'mch_2')).toBe('locked');
  });

  it('and a machine never met here that still has the one that is over is given its end', async () => {
    const { b, cp, phone, all } = await locked();
    const m = await LockedMachine.make('mch_2');
    cp.machines.set('mch_2', m);
    // Another browser of the person's locked it, and this one never heard of it.
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_1', 'pass_required'));
    expect(await c.lock.unlock(phone)).toBe('done');
    await c.lock.lockMachine('mch_2');
    expect(m.state).toBe('on');
    b.here();
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    const { touches } = phone;
    await b.lock.heed('mch_2', 'pass_required');
    expect(m.state).toBe('off');
    expect(phone.touches).toBe(touches);
    expect(where(b.lock, 'mch_2')).toBe('unlocked');
  });

  it('though this browser lost what it knew, until a machine says that it is off and none says on', async () => {
    const { b, cp, machines, all, phone } = await locked('mch_1', 'mch_2');
    const lost = b.page({ store: new MemoryLockStore() });
    const [one, two] = machines;
    if (one === undefined || two === undefined) throw new Error('no machines');
    expect(await lost.look(all)).toBe('locked');
    expect(await lost.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toBe('locked');
    // Silence is not "off".
    cp.machines.clear();
    const silent = b.page({ store: new MemoryLockStore() });
    expect(await silent.look(all)).toBe('silent');
    expect(await silent.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toBe('locked');
    expect(() => silent.forNew()).toThrow(LockStop);
    // Nor is a machine that cannot read its own.
    const broken = await LockedMachine.make('mch_1');
    broken.state = 'unreadable';
    cp.machines.set('mch_1', broken);
    expect(await stop(b.page({ store: new MemoryLockStore() }).taken('mch_1'))).toBe('unlock');
    cp.machines.set('mch_1', one).set('mch_2', two);
    await one.unlock();
    await silent.look(all);
    await vi.waitFor(() => expect(where(silent, 'mch_2')).toBe('other'));
    expect(silent.view.mayRetire).toBe(false);
    await two.unlock();
    const next = b.page({ store: new MemoryLockStore() });
    expect(await next.look(all)).toBe('none');
    expect(next.view.mayRetire).toBe(true);
    expect(next.forNew()).toBeNull();
    expect(await next.machine('mch_1', one.hostKey)).toMatchObject({ state: 'off' });
    expect(await next.turnOn(phone, 'Lem', all, go)).toMatchObject({ notLocked: [] });
  });
});

describe('what stops short of a touch, or after it', () => {
  it('a passkey that was not made is not one that was not used, and a device with no screen lock is told', async () => {
    const { b, all } = await (async () => {
      const w = await world();
      return { b: new Browser(w.cp), all: listed('mch_1') };
    })();
    for (const [name, why] of [
      ['NotAllowedError', 'not-made'],
      ['AbortError', 'not-made'],
      ['ConstraintError', 'no-screen-lock'],
      ['NotSupportedError', 'unsupported'],
    ] as const) {
      const phone = new FakeAuthenticator();
      phone.create = () => Promise.reject(new DOMException('', name));
      expect(await b.lock.turnOn(phone, 'Lem', all, go), name).toBe(why);
    }
  });

  it('a pass that could not be written says so, and is no dialog that was closed', async () => {
    const { b, phone, all } = await locked();
    const full = () => Promise.reject(new DOMException('the disk is full', 'AbortError'));
    b.store.keepMe = full;
    expect(await stop(b.lock.unlock(phone))).toBe('unsaved');
    b.store.keepPending = full;
    expect(await stop(b.lock.change({ signOut: true }, phone, all))).toBe('unsaved');
    expect(b.lock.view.pending).toBeNull();
  });
});

describe('a machine that cannot use the lock', () => {
  it.each(['unreadable', 'unwritable'] as const)(
    'is stuck where it signs that its own is %s',
    async (state) => {
      const { b, m, all } = await locked();
      m.state = state;
      await b.lock.look(all);
      await vi.waitFor(() =>
        expect(b.lock.view.machines.get('mch_1')).toMatchObject({ stands: 'locked', on: true, stuck: true }),
      );
    },
  );
});

describe('what is kept here', () => {
  it('is not read yet, then known, also once the lock was turned off', async () => {
    const { b, phone, all } = await locked();
    const page = b.page();
    expect(page.view).toMatchObject({ kept: 'loading', state: 'off' });
    await vi.waitFor(() => expect(page.view.kept).toBe('known'));
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    expect(b.lock.view).toMatchObject({ kept: 'known', state: 'off' });
    const next = b.page();
    expect(next.view.kept).toBe('loading');
    await vi.waitFor(() => expect(next.view).toMatchObject({ kept: 'known', state: 'off' }));
    next.close();
    expect(next.view.kept).toBe('loading');
  });

  it('is known with a pass that cannot be checked, which counts for none and is put right by a touch', async () => {
    const { b, phone, all } = await locked();
    const me = await b.store.me('u_1');
    if (me === null) throw new Error('no pass');
    // Not even bytes, so that reading it fails in a way of its own.
    await b.store.keepMe(
      'u_1',
      { ...me, pass: -1 as unknown as Uint8Array },
      must(await b.store.chain('u_1')),
    );
    const page = b.page();
    await vi.waitFor(() => expect(page.view).toMatchObject({ kept: 'known', state: 'locked', until: null }));
    expect(await stop(page.machine('mch_1', null))).toBe('unlock');
    await page.look(all);
    expect(await page.unlock(phone)).toBe('done');
    const next = b.page();
    await vi.waitFor(() => expect(next.view.state).toBe('open'));
  });

  it('is unreadable where the store does not open, and what is gone is never "no lock"', async () => {
    const { b } = await locked();
    const broken = new MemoryLockStore();
    broken.chain = () => Promise.reject(new Error('blocked'));
    const blocked = b.page({ store: broken });
    await vi.waitFor(() => expect(blocked.view.kept).toBe('unreadable'));
    expect(blocked.view.state).toBe('off');
    expect(() => blocked.forNew()).toThrow(LockStop);
    const gone = b.page({ store: new MemoryLockStore() });
    expect(() => gone.forNew()).toThrow(LockStop);
    await vi.waitFor(() => expect(gone.view).toMatchObject({ kept: 'known', state: 'locked' }));
    expect(() => gone.forNew()).toThrow(LockStop);
    // Nor is one called over that cannot be read.
    setFlag('u_1', 'over');
    const page = b.page({ store: broken });
    await vi.waitFor(() => expect(page.view.kept).not.toBe('loading'));
    expect(page.view.kept).toBe('unreadable');
  });

  it('is nothing where there never was a lock, and known once a machine shows one', async () => {
    const { cp } = await locked();
    const c = new Browser(cp);
    expect(c.lock.view.kept).toBe('none');
    await stop(c.lock.heed('mch_1', 'pass_required'));
    expect(c.lock.view).toMatchObject({ kept: 'known', state: 'locked' });
    expect(await stop(c.lock.taken('mch_1'))).toBe('unlock');
  });

  it('of a lock that is over does not stop a machine added since', async () => {
    const { b, cp, phone, all } = await locked();
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    cp.machines.set('mch_2', await LockedMachine.make('mch_2'));
    // Its refusal is worth one more try, as from a machine without a lock.
    await b.lock.heed('mch_2', 'pass_required');
    expect(where(b.lock, 'mch_2')).toBe('unlocked');
    await b.lock.taken('mch_2');
    expect(await b.lock.machine('mch_2', null)).toBeNull();
    await b.lock.taken('mch_1');
    cp.machines.set('mch_1', await LockedMachine.make('mch_1'));
    expect(await stop(b.lock.taken('mch_1'))).toBe('identity');
  });

  it('tells for each machine whether it locked, by its own word and no other', async () => {
    const { cp } = await world('mch_1', 'mch_2', 'mch_3');
    const list = [...listed('mch_1', 'mch_2'), ...listed('mch_3').map((x) => ({ ...x, online: false }))];
    // A start that is kept back, and called done.
    const lied = new Browser(cp, { run: async () => ({ ok: true }) });
    expect(await lied.lock.turnOn(new FakeAuthenticator(), 'Lem', list, go)).toEqual({
      locked: [],
      notLocked: ['mch_1', 'mch_2', 'mch_3'],
    });
    const b = new Browser(cp);
    expect(await b.lock.turnOn(new FakeAuthenticator(), 'Lem', list, go)).toEqual({
      locked: ['mch_1', 'mch_2'],
      notLocked: ['mch_3'],
    });
  });
});

describe('unlocking', () => {
  // The pass is over, and a new page has only what is stored.
  const later = async () => {
    const w = await locked();
    w.b.lock.close();
    now += MAX_LIFE + 1;
    const page = w.b.page();
    await vi.waitFor(() => expect(page.view.state).toBe('locked'));
    return { ...w, page, before: w.phone.touches };
  };

  it('spends no touch while no machine answers', async () => {
    const { cp, m, page, phone, before } = await later();
    cp.machines.delete('mch_1');
    expect(await page.unlock(phone)).toBe('no-machine');
    expect(phone.touches).toBe(before);
    expect(page.view).toMatchObject({ state: 'locked', checked: false, asking: false });
    cp.machines.set('mch_1', m);
    expect(await page.unlock(phone)).toBe('done');
    expect(phone.touches).toBe(before + 1);
    expect(page.view).toMatchObject({ state: 'open', checked: true });
  });

  it('spends none on the word of another key than the machine has', async () => {
    const { b, cp, page, phone, before } = await later();
    const chain = await b.store.chain('u_1');
    if (chain === null) throw new Error('no chain');
    const liar = await LockedMachine.make('mch_1');
    await liar.lock(chain.lockId, chain);
    cp.machines.set('mch_1', liar);
    expect(await page.unlock(phone)).toBe('no-machine');
    expect(phone.touches).toBe(before);
  });

  it('signs for what the machines have now, not for what was stored', async () => {
    const { b, cp, m, phone, all } = await locked();
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_1', 'pass_required'));
    expect(await c.lock.unlock(phone)).toBe('done');
    b.lock.close();
    now += MAX_LIFE + 1;
    expect(await c.lock.unlock(phone)).toBe('done');
    expect(await c.lock.change({ signOut: true }, phone, all)).toBe('done');
    b.here();
    const page = b.page();
    expect(await page.unlock(phone)).toBe('done');
    expect(page.view.state).toBe('open');
    expect((await b.store.chain('u_1'))?.changes).toEqual(m.chain?.changes);
  });

  it('has a machine asked before the press, and only while it may be needed', async () => {
    const { cp, page, all, phone, before } = await later();
    const asked = cp.requests.length;
    page.online(all);
    await vi.waitFor(() => expect(page.view).toMatchObject({ checked: true, asking: false }));
    expect(phone.touches).toBe(before);
    const once = cp.requests.length;
    expect(once).toBeGreaterThan(asked);
    expect(page.view.awaits).toBe(false);
    now += 60;
    page.online(all);
    await quiet();
    expect(cp.requests).toHaveLength(once);
  });
});

describe('looking', () => {
  it('says that there is a lock only when a machine says so now', async () => {
    const { b, cp, m, all } = await locked();
    expect(await b.lock.look(all)).toBe('locked');
    cp.machines.delete('mch_1');
    expect(await b.lock.look(all)).toBe('silent');
    expect(await b.lock.look(all.map((x) => ({ ...x, online: false })))).toBe('silent');
    const chain = await b.store.chain('u_1');
    if (chain === null) throw new Error('no chain');
    const liar = await LockedMachine.make('mch_1');
    await liar.lock(chain.lockId, chain);
    cp.machines.set('mch_1', liar);
    expect(await b.lock.look(all)).toBe('silent');
    cp.machines.set('mch_1', m);
    expect(await b.lock.look(all)).toBe('locked');
  });

  it('calls a machine offline that is not there, and still tells whether its last word was off', async () => {
    const away = (list: MachineSummary[]) => list.map((x) => ({ ...x, online: false }));
    const { b, all, machines } = await locked('mch_1', 'mch_2');
    const row = () => b.lock.view.machines.get('mch_1');
    const again: (() => Promise<unknown>)[] = [
      () => b.lock.look([...away(listed('mch_1')), ...listed('mch_2')]),
      () => b.lock.look(listed('mch_2')),
      () => b.lock.look(away(all)),
      async () => b.lock.online(away(all)),
    ];
    for (const said of ['locked', 'unlocked'] as const) {
      for (const fn of again) {
        await b.lock.look(all);
        await vi.waitFor(() => expect(row()?.stands).toBe(said));
        await fn();
        await vi.waitFor(() => expect(row()?.stands).toBe('offline'));
        expect(row()?.off).toBe(said === 'unlocked');
      }
      await machines[0]?.unlock();
    }
  });

  it('says nothing of a machine by an answer that could not be kept', async () => {
    const { b, all } = await locked();
    await b.lock.look(all);
    expect(where(b.lock)).toBe('locked');
    b.store.keepMachine = () => Promise.reject(new Error('disk full'));
    await expect(b.lock.taken('mch_1')).rejects.toThrow('disk full');
    expect(where(b.lock)).toBe('offline');
  });

  it('takes no old answer of one machine for what another says now', async () => {
    const { b, cp, all } = await locked('mch_1', 'mch_2');
    await b.lock.look(all);
    const chain = await b.store.chain('u_1');
    if (chain === null) throw new Error('no chain');
    const liar = await LockedMachine.make('mch_1');
    await liar.lock(chain.lockId, chain);
    cp.machines.set('mch_1', liar);
    // The other is asked, and has not answered when the made-up one does.
    let over = () => {};
    const held = new Promise<void>((r) => (over = r));
    cp.relay = async (r, q) => {
      if (q.machine_id !== 'mch_2') return [r];
      await held;
      return [{ ...r, sig: r.sig.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')) }];
    };
    let said: string | null = null;
    const looking = b.lock.look(all).then((x) => (said = x));
    await vi.waitFor(() => expect(where(b.lock)).toBe('changed'));
    await quiet();
    expect(said).toBeNull();
    b.lock.close();
    over();
    void looking;
  });
});

describe('machines that were away', () => {
  // Another browser that knows both machines and is unlocked.
  const joined = async (w: Awaited<ReturnType<typeof locked>>) => {
    const c = new Browser(w.cp);
    await c.lock.look(w.all);
    expect(await c.lock.unlock(w.phone)).toBe('done');
    await vi.waitFor(() => {
      for (const id of ['mch_1', 'mch_2']) expect(where(c.lock, id)).toBe('locked');
    });
    return c;
  };
  const away = async (w: Awaited<ReturnType<typeof locked>>, id: string, fn: () => Promise<unknown>) => {
    const m = w.cp.machines.get(id);
    if (m === undefined) throw new Error('no machine');
    w.cp.machines.delete(id);
    await fn();
    w.cp.machines.set(id, m);
  };

  it('for different Changes are both only behind, whichever answers first', async () => {
    for (const first of ['mch_1', 'mch_2']) {
      const w = await locked('mch_1', 'mch_2');
      const c = await joined(w);
      w.b.here();
      expect(await w.b.lock.change({ signOut: true }, w.phone, w.all)).toBe('done');
      await away(w, 'mch_1', () => w.b.lock.change({ signOut: true }, w.phone, listed('mch_2')));
      const second = first === 'mch_1' ? 'mch_2' : 'mch_1';
      let release = () => {};
      const waits = new Promise<void>((r) => (release = r));
      w.cp.relay = async (r, q) => {
        if (q.machine_id === second) await waits;
        return [r];
      };
      c.here();
      const all = c.lock.look(w.all);
      const own = { mch_1: 'locked', mch_2: 'locked' }[first];
      await vi.waitFor(() => expect(where(c.lock, first)).toBe(own));
      release();
      await all;
      await vi.waitFor(() => expect(where(c.lock, 'mch_2')).toBe('locked'));
      await vi.waitFor(() => expect(where(c.lock)).toBe('behind'));
    }
  });

  it('do not decide what a Change is made on: the newest there is does', async () => {
    const w = await locked('mch_1', 'mch_2');
    const c = await joined(w);
    w.b.here();
    await away(w, 'mch_1', () => w.b.lock.change({ signOut: true }, w.phone, listed('mch_2')));
    c.here();
    expect(await c.lock.change({ signOut: true }, w.phone, w.all)).toBe('done');
    for (const id of ['mch_1', 'mch_2']) expect(where(c.lock, id)).toBe('locked');
  });

  it('while Lock was turned off are no lock to stop for when it is turned on again', async () => {
    const w = await locked('mch_1', 'mch_2');
    const { b, phone, all } = w;
    await away(w, 'mch_1', async () => {
      expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    });
    expect(await b.lock.look(all)).toBe('none');
    expect(await b.lock.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toHaveProperty('locked');
    const lockId = (await b.store.chain('u_1'))?.lockId;
    for (const m of w.machines) expect(m.chain?.state.lockId).toEqual(lockId);
  });

  it('while Lock was turned off and on again are taken out of the old lock first', async () => {
    const w = await locked('mch_1', 'mch_2');
    const { b, phone, all } = w;
    await away(w, 'mch_1', async () => {
      expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
      expect(await b.lock.turnOn(new FakeAuthenticator(), 'Lem', listed('mch_2'), go)).toHaveProperty(
        'locked',
      );
    });
    await b.lock.look(all);
    await vi.waitFor(() => expect(where(b.lock)).toBe('behind'));
    await b.page().lockMachine('mch_1');
    expect(w.m.chain?.state.lockId).toEqual((await b.store.chain('u_1'))?.lockId);
  });
});

describe('a touch', () => {
  it('that a Change overtook, which ended every pass, does not say it opened anything', async () => {
    const { b, cp, all, phone } = await locked();
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_1', 'pass_required'));
    expect(await c.lock.unlock(phone)).toBe('done');
    now += MAX_LIFE + 1;
    const page = c.page();
    await page.look(all);
    const touch: FakeAuthenticator['touch'] = async (o) => {
      const a = await phone.touch(o);
      expect(await b.lock.unlock(phone)).toBe('done');
      expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
      await page.look(all);
      return a;
    };
    expect(await page.unlock({ touch })).toBe('needs-unlock');
    expect(await page.unlock(phone)).toBe('done');
    expect(page.view.state).toBe('open');
  });
});

describe('what a touch signed', () => {
  it.each(['an unlock', 'the first here', 'turning Lock on'])(
    'is written after what the page is reading already: %s',
    async (what) => {
      const w =
        what === 'turning Lock on' ? { ...(await world()), phone: new FakeAuthenticator() } : await locked();
      const b = 'b' in w && what === 'an unlock' ? w.b : new Browser(w.cp);
      const all = listed('mch_1');
      await b.lock.look(all);
      const { store } = b;
      const did: string[] = [];
      let [free, signed] = [() => {}, () => {}];
      const held = new Promise<void>((r) => (free = r));
      const isSigned = new Promise<void>((r) => (signed = r));
      const { machines, replaceChain, keepMe } = store;
      store.replaceChain = (...a) => {
        did.push('write');
        return replaceChain(...a);
      };
      store.keepMe = (...a) => {
        did.push('write');
        return keepMe(...a);
      };
      const touch: FakeAuthenticator['touch'] = async (o) => {
        const a = await w.phone.touch(o);
        // As another tab leaves it that is about to write.
        setFlag('u_1', 'on');
        store.machines = async (id) => {
          await held;
          did.push('read');
          return machines(id);
        };
        store.wrote();
        signed();
        return a;
      };
      const k = { create: w.phone.create, touch };
      const pressed = what === 'turning Lock on' ? b.lock.turnOn(k, 'Lem', all, go) : b.lock.unlock(k);
      await isSigned;
      await quiet();
      expect(did).toEqual([]);
      free();
      await pressed;
      expect(did.slice(0, 2)).toEqual(['read', 'write']);
    },
  );
});

describe('two tabs', () => {
  it('never keep the pass of one key beside the other key', async () => {
    const { b, m, phone, all } = await locked();
    await b.store.forgetMe();
    const [one, two] = [b.page(), b.page()];
    await one.look(all);
    await two.look(all);
    const touch: FakeAuthenticator['touch'] = async (o) => {
      const signed = await phone.touch(o);
      expect(await two.unlock(phone)).toBe('done');
      b.store.wrote();
      return signed;
    };
    expect(await one.change({ signOut: true }, { touch }, all)).toBe('done');
    const next = b.page();
    await next.look(all);
    if (next.view.state !== 'open') expect(await next.unlock(phone)).toBe('done');
    const me = must(await b.store.me('u_1'));
    const { browserKey } = await verifyPass(must(m.chain).state, me.pass, clock());
    const message = new Uint8Array(32);
    expect(await verifyBrowser(browserKey, message, await signProof(me.key, message))).toBe(true);
  });

  it('never put a pass that is over in the place of a good one, even with no word of the Change', async () => {
    const { b, phone, all } = await locked();
    const page = b.page();
    await page.look(all);
    const touch: FakeAuthenticator['touch'] = async (o) => {
      const signed = await phone.touch(o);
      expect(await page.change({ signOut: true }, phone, all)).toBe('done');
      return signed;
    };
    await b.lock.unlock({ touch });
    const next = b.page();
    await next.look(all);
    expect(next.view.state).toBe('open');
  });

  it('of which one adds a passkey during a touch in the other both list it after that, with no word between them', async () => {
    const { b, phone, all } = await locked();
    const other = b.page();
    await other.look(all);
    const touch: FakeAuthenticator['touch'] = async (o) => {
      const signed = await phone.touch(o);
      const { passkey } = await anotherPasskey({ lock: other });
      expect(await other.change({ add: passkey, name: '' }, phone, all)).toBe('done');
      return signed;
    };
    await b.lock.unlock({ touch });
    expect(b.lock.view.state).toBe('open');
    expect(b.lock.view.passkeys).toHaveLength(2);
    expect(other.view.passkeys).toHaveLength(2);
  });

  it('never put a shorter history in the place of a longer one, nor a pass that is over', async () => {
    const w = await locked('mch_1', 'mch_2');
    w.cp.machines.delete('mch_1');
    expect(await w.b.lock.change({ signOut: true }, w.phone, listed('mch_2'))).toBe('done');
    w.cp.machines.set('mch_1', w.m);
    const c = new Browser(w.cp);
    const late = c.page();
    await stop(c.lock.heed('mch_2', 'pass_required'));
    await stop(late.heed('mch_1', 'pass_required'));
    const touch: FakeAuthenticator['touch'] = async (o) => {
      expect(await c.lock.unlock(w.phone)).toBe('done');
      return w.phone.touch(o);
    };
    expect(await late.unlock({ touch })).toBe('done');
    expect((await c.store.chain('u_1'))?.changes).toHaveLength(1);
    expect(late.view.state).toBe('open');
    expect(c.page().view.kept).toBe('loading');
    const next = c.page();
    await next.look(listed('mch_2'));
    expect(next.view.state).toBe('open');
  });
});

describe('a pane', () => {
  const pane = (o: Partial<LockView> = {}, guest = false) => {
    const lock = fakeLock(o);
    return { lock, at: forMachine(lock, 'mch_1', guest) };
  };
  const names = (lock: ReturnType<typeof fakeLock>) => lock.calls.map((c) => c.what);

  it('on a share is shown nothing and asks no machine', async () => {
    const { lock, at } = pane({ state: 'open' }, true);
    lock.answer('connection', async () => 'shown');
    expect(await at.answer(ask())).toBeUndefined();
    expect(await stop(at.refused('pass_required'))).toBe('refused');
    expect(names(lock)).toEqual([]);
    await at.check({ pub: 'AA', key_version: 1 });
    expect(lock.calls.at(-1)?.args).toEqual(['mch_1', { pub: 'AA', key_version: 1 }, true]);
  });

  it('comes back when what stopped it is put right, and not before', () => {
    const { lock, at } = pane({ state: 'locked' });
    let n = 0;
    at.changed?.('unlock', () => n++);
    lock.show({ pending: 'add' });
    expect(n).toBe(0);
    lock.show({ state: 'open' });
    lock.show({ state: 'locked' });
    lock.show({ state: 'open' });
    expect(n).toBe(1);
  });

  it.each(['unlock', 'stuck', 'ended', 'old'] as const)(
    '%s: comes back once Lock is off at the machine, by its own word',
    (was) => {
      const { lock, at } = pane({ state: 'locked' });
      let n = 0;
      at.changed?.(was, () => n++);
      const says = (stands: Standing, off: boolean) =>
        lock.show({
          machines: new Map([
            [
              'mch_1',
              {
                stands,
                off,
                on: !off,
                behind: true,
                stuck: false,
                split: false,
                unread: false,
                unwritable: false,
                branch: null,
                other: false,
                vouched: false,
                shares: null,
                sharesCut: false,
                grants: null,
                links: null,
                accessCut: false,
                inStep: false,
                pinned: null,
              },
            ],
          ]),
        });
      says('unlocked', false);
      says('offline', true);
      expect(n).toBe(0);
      says('unlocked', true);
      expect(n).toBe(1);
    },
  );

  it('hears each time that the unlock is over, for a machine of the owner’s own that is locked', () => {
    const machine = { stands: 'locked', off: false, on: true } as MachineView;
    const on = new Map([['mch_1', machine]]);
    const off = new Map([['mch_1', { ...machine, on: false, off: true }]]);
    const heard = (machines: LockView['machines'], guest = false) => {
      const { lock, at } = pane({ state: 'open', machines }, guest);
      const fn = vi.fn();
      const end = at.shut?.(fn);
      lock.show({ pending: 'add' });
      expect(fn).not.toHaveBeenCalled();
      lock.show({ state: 'locked' });
      lock.show({ pending: null });
      lock.show({ state: 'open' });
      lock.show({ state: 'locked' });
      end?.();
      lock.show({ state: 'open' });
      lock.show({ state: 'locked' });
      return fn.mock.calls.length;
    };
    expect(heard(on)).toBe(2);
    expect(heard(off)).toBe(0);
    expect(heard(on, true)).toBe(0);
  });

  it('identity: comes back once the key that changed is verified, and not while only another is named', () => {
    const { lock, at } = pane({ state: 'open' });
    let n = 0;
    at.changed?.('identity', () => n++);
    const says = (stands: Standing) =>
      lock.show({
        machines: new Map([
          [
            'mch_1',
            {
              stands,
              off: false,
              on: false,
              behind: false,
              stuck: false,
              split: false,
              unread: false,
              unwritable: false,
              branch: null,
              other: false,
              vouched: false,
              shares: null,
              sharesCut: false,
              grants: null,
              links: null,
              accessCut: false,
              inStep: false,
              pinned: null,
            },
          ],
        ]),
      });
    says('locked');
    says('locked');
    says('changed');
    says('offline');
    expect(n).toBe(0);
    says('locked');
    says('locked');
    expect(n).toBe(1);
  });
});

describe('a machine with another chain', () => {
  it('that was off when Lock came on is given the whole of it, part by part', async () => {
    const { b, cp, m, phone, all } = await locked();
    for (let i = 0; i < 3; i++) await b.lock.change({ signOut: true }, phone, all);
    const late = await LockedMachine.make('mch_2');
    cp.machines.set('mch_2', late);
    await b.lock.lockMachine('mch_2');
    expect(late.state).toBe('on');
    expect(late.chain?.heads.at(-1)).toEqual(m.chain?.heads.at(-1));
  });

  it('that was added with the lock is let in on once it has it', async () => {
    const { b, cp } = await locked();
    const added = await LockedMachine.make('mch_2');
    const now = b.lock.forNew();
    if (now === null) throw new Error('no lock');
    await added.join(now.id, now.head);
    cp.machines.set('mch_2', added);
    const stranger = await LockedMachine.make('mch_2');
    await b.lock.added('mch_2', added.machineKey, 1);
    expect(await stop(b.lock.added('mch_2', stranger.machineKey, 1))).toBe('identity');
    expect(await stop(b.lock.heed('mch_2', 'pass_required'))).toBe('none');
    expect(added.state).toBe('on');
  });

  it('is not believed about a head that its Changes do not end at', async () => {
    const { b, m, all, phone } = await locked();
    const chain = m.chain;
    expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    const [c] = m.chain?.changes ?? [];
    if (chain === null || c === undefined) throw new Error('no Change');
    // Back before that Change, in a browser that has not heard of it.
    const store = new MemoryLockStore();
    const before = { account: 'u_1', lockId: chain.state.lockId, ...chain };
    await store.replaceChain(before, null);
    const pin = await b.store.machine('u_1', 'mch_1');
    if (pin === null) throw new Error('no pin');
    await store.keepMachine(pin);
    const report = m.report.bind(m);
    m.report = (from) => ({ ...report(from), head: encodeBase64Url(new Uint8Array(32).fill(9)) });
    const page = b.page({ store });
    await page.look(all);
    expect(where(page)).toBe('behind');
    expect(await stop(page.heed('mch_1', 'pass_required'))).toBe('stuck');
    expect((await store.chain('u_1'))?.changes).toHaveLength(0);
  });

  it('whose parts disagree is believed for nothing that the last part does not say', async () => {
    const { b, m, all, phone } = await locked();
    const began = await b.store.chain('u_1');
    const pin = await b.store.machine('u_1', 'mch_1');
    for (let i = 0; i < 2; i++) expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    const { chain } = m;
    if (chain === null || began === null || pin === null) throw new Error('nothing kept');
    const [one, two] = [chain.changes.slice(0, 1), chain.changes];
    m.part = 1;
    const report = m.report.bind(m);
    const from = async (last: (r: LockReport) => LockReport) => {
      const store = new MemoryLockStore();
      await store.replaceChain(began, null);
      await store.keepMachine(pin);
      m.report = (n) => (n < 2 ? report(n) : last(report(n)));
      await b.page({ store }).look(all);
      return (await store.chain('u_1'))?.changes;
    };
    // As it is: two parts, one report.
    expect(await from((r) => r)).toEqual(two);
    // The first part's head is the later one, and the last one's comes before the last Change.
    const head = encodeBase64Url(chain.heads[1] ?? new Uint8Array());
    expect(await from((r) => ({ ...r, head }))).toEqual([]);
    expect(await from((r) => ({ ...r, head, changes: [] }))).toEqual(one);
  });

  it('is not read in part from one key and in part from another', async () => {
    const { b, cp, m, all, phone } = await locked();
    for (let i = 0; i < 2; i++) expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    if (m.chain === null) throw new Error('no chain');
    const liar = await LockedMachine.make('mch_1');
    await liar.lock(m.chain.state.lockId, m.chain);
    m.part = 1;
    const c = new Browser(cp);
    cp.relay = (r) => {
      cp.machines.set('mch_1', liar);
      return [r];
    };
    expect(await stop(c.lock.heed('mch_1', 'pass_required'))).toBe('silent');
    // One machine that is given another Change between two parts is only further on.
    cp.machines.set('mch_1', m);
    cp.relay = (r) => [r];
    expect(await stop(c.lock.heed('mch_1', 'pass_required'))).toBe('unlock');
  });

  it('is read in parts', async () => {
    const { b, cp, m, phone, all } = await locked();
    for (let i = 0; i < 3; i++) await b.lock.change({ signOut: true }, phone, all);
    m.part = 1;
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_1', 'pass_required'));
    expect(await c.lock.unlock(phone)).toBe('done');
    expect(await stop(c.lock.machine('mch_1', null))).toBe('none');
  });
});

describe('the key to seal to in a report', () => {
  it('is another with every new secret, which says nothing of whether Lock is on', async () => {
    const { b, cp, m, all, phone } = await locked();
    const told: string[] = [];
    const page = b.page({ renewed: (id) => void told.push(id) });
    await page.look(all);
    const row = () => page.view.machines.get('mch_1');
    const before = { view: page.view.state, ...row(), shares: null };
    expect(before).toMatchObject({ view: 'open', stands: 'locked', behind: false });
    told.length = 0;
    // A new secret alone, such as after the machine lost its list of used operations.
    cp.machines.set('mch_1', await m.withLockKey());
    await page.look(all);
    expect(told).toEqual(['mch_1']);
    expect({ view: page.view.state, ...row(), shares: null }).toEqual(before);
    expect(page.view.awaits).toBe(false);
    // And with the lock over, a new key is no lock that came back.
    expect(await page.change({ off: true }, phone, all)).toBe('done');
    expect(row()?.stands).toBe('unlocked');
    const off = cp.machines.get('mch_1');
    if (off === undefined) throw new Error('no machine');
    cp.machines.set('mch_1', await off.withLockKey());
    await page.look(all);
    expect(page.view.state).toBe('off');
    expect(row()?.stands).toBe('unlocked');
  });
});

describe('a machine nobody has asked on this visit', () => {
  it('stands after a reload as it last said, until it was asked and did not answer', async () => {
    const { b, cp, all } = await locked('mch_1', 'mch_2');
    now += 3600;
    const page = b.page();
    await vi.waitFor(() => expect(page.view.kept).toBe('known'));
    // At load each that has the lock is asked.
    const before = cp.requests.length;
    page.online(all);
    const asked = () => new Set(cp.requests.slice(before).map((q) => q.machine_id));
    await vi.waitFor(() => expect(asked()).toEqual(new Set(['mch_1', 'mch_2'])));
    await vi.waitFor(() => expect(page.view.asking).toBe(false));
    expect(where(page, 'mch_2')).toBe('locked');
    cp.machines.delete('mch_2');
    const meanwhile: unknown[] = [];
    const off = page.subscribe(() => {
      if (page.view.asking) meanwhile.push(where(page, 'mch_2'));
    });
    expect(await page.look(all)).toBe('locked');
    off();
    expect(meanwhile[0]).toBe('locked');
    await vi.waitFor(() => expect(where(page, 'mch_2')).toBe('offline'));
    expect(where(page, 'mch_1')).toBe('locked');
  });

  it('was off when it was last heard, also after a reload', async () => {
    const { b, all } = await locked('mch_1', 'mch_2').then(async (w) => (await w.machines[1]?.unlock(), w));
    await b.lock.look(all);
    await vi.waitFor(() => expect(where(b.lock, 'mch_2')).toBe('unlocked'));
    const page = b.page();
    await vi.waitFor(() => expect(page.view.kept).toBe('known'));
    expect(page.view.machines.get('mch_2')).toMatchObject({ stands: 'unlocked', off: true });
  });

  it('is not off by the word of another key than it was added with', async () => {
    const { b, cp, all } = await locked();
    await b.lock.added('mch_2', (await LockedMachine.make('mch_2')).machineKey, 1);
    cp.machines.set('mch_2', await LockedMachine.make('mch_2'));
    await b.lock.look([...all, ...listed('mch_2')]);
    await stop(b.lock.heed('mch_2', 'pass_required'));
    expect(cp.requests.map((r) => r.machine_id)).toContain('mch_2');
    expect(b.lock.view.machines.get('mch_2')).toMatchObject({ stands: 'changed', off: false });
  });

  it('is offline where it was never heard', async () => {
    const { b, cp, all } = await locked();
    b.lock.online([...all, ...listed('mch_2')]);
    await vi.waitFor(() => expect(where(b.lock, 'mch_2')).toBe('offline'));
    expect(cp.requests.at(-1)?.machine_id).toBe('mch_2');
  });
});

describe('a machine too old for Lock', () => {
  const old = (cp: FakeControlPlane, ...ids: string[]) =>
    (cp.refuse = (q) => (ids.includes(q.machine_id) ? 'engine_outdated' : null));

  it('is not locked, is opened as without Lock, and says what to do when it is to be locked', async () => {
    const { b, cp, all } = await locked();
    const m = await LockedMachine.make('mch_2');
    cp.machines.set('mch_2', m);
    old(cp, 'mch_2');
    const both = [...all, ...listed('mch_2')];
    b.lock.online(both);
    await vi.waitFor(() => expect(where(b.lock, 'mch_2')).toBe('unlocked'));
    // It signed nothing, so its last word was not "off".
    expect(b.lock.view.machines.get('mch_2')?.off).toBe(false);
    expect(b.lock.view.awaits).toBe(false);
    expect(await stop(b.lock.lockMachine('mch_2'))).toBe('old');
    const { pub } = await newTabKey();
    expect(await b.lock.delegate({ machineId: 'mch_2', resource: 'trm_1' }, pub)).toBeNull();
    expect(await b.lock.machine('mch_2', null)).toBeNull();
    expect((await b.lock.machine('mch_2', m.hostKey))?.machineKey).toEqual(m.machineKey);
    expect(await b.lock.connection('mch_2', ask())).toBe('AA');
    // It is held to that key from then on.
    expect(await stop(b.lock.machine('mch_2', (await LockedMachine.make('mch_2')).hostKey))).toBe('identity');
    // Once it is not too old any more, one press locks it.
    old(cp);
    await b.lock.lockMachine('mch_2');
    expect(where(b.lock, 'mch_2')).toBe('locked');
  });

  it('is so by the control plane alone, so nothing else is decided by it', async () => {
    const { b, cp, m, all } = await locked();
    old(cp, 'mch_1');
    // Of one that has signed that it is locked, it is only silence.
    expect(await stop(b.lock.look(all))).toBe('old');
    expect(await stop(b.lock.look([]))).toBe('none');
    expect(where(b.lock)).toBe('offline');
    expect(b.lock.view).toMatchObject({ state: 'open', mayRetire: false });
    expect(await b.lock.turnOn(new FakeAuthenticator(), 'Lem', all, go).catch(() => 'stopped')).toBe(
      'locked',
    );
    // It is shown what a locked machine asks for, and held to its key.
    expect((await m.shown((await b.lock.connection('mch_1', ask())) ?? ''))?.[0]).toBe(1);
    expect(await stop(b.lock.machine('mch_1', (await LockedMachine.make('mch_1')).hostKey))).toBe('identity');
    const c = new Browser(cp);
    expect(await stop(c.lock.look(all))).toBe('old');
    expect(await c.lock.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toBe('no-machine');
  });
});

describe('too many requests', () => {
  it('stop a press with words of their own, and change nothing that is said of a machine', async () => {
    const { b, cp, m, all, phone } = await locked();
    await b.lock.look(all);
    cp.refuse = () => 'rate_limited';
    const { touches } = phone;
    expect(await stop(b.lock.look(all))).toBe('busy');
    expect(await stop(b.lock.lockMachine('mch_1'))).toBe('busy');
    expect(await stop(b.lock.change({ signOut: true }, phone, all))).toBe('busy');
    expect(phone.touches).toBe(touches);
    expect(where(b.lock)).toBe('locked');
    // What was signed before stays, and arrives with a later reading of the list.
    const first = cp.requests.length;
    cp.refuse = () => (cp.requests.length > first + 1 ? 'rate_limited' : null);
    expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    expect(b.lock.view.pending).toBe('signOut');
    cp.refuse = () => null;
    now += 60;
    b.lock.online(all);
    await vi.waitFor(() => expect(b.lock.view.pending).toBeNull());
    expect(m.chain?.changes).toHaveLength(1);
  });
});

describe('the shares a machine holds', () => {
  it('are shown as it tells them, and as not told where it could not read them', async () => {
    const { b, m, phone, all } = await locked();
    const row = () => b.lock.view.machines.get('mch_1');
    m.shares = [
      given,
      { ...given, id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9V2', held: 'listener_changed', ended: true },
    ];
    m.sharesCut = true;
    // In more than one part, of which only the last tells.
    for (let i = 0; i < 2; i++) await b.lock.change({ signOut: true }, phone, all);
    m.part = 1;
    await b.lock.look(all);
    const { not_after, ...rest } = given;
    const one = { ...rest, notAfter: not_after, held: false, ended: false };
    expect(row()).toMatchObject({
      shares: [one, { ...one, id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9V2', held: true, ended: true }],
      sharesCut: true,
    });
    m.shares = null;
    await b.lock.look(all);
    expect(row()).toMatchObject({ stands: 'locked', shares: null, sharesCut: false });
    m.shares = [];
    m.sharesCut = false;
    await b.lock.look(all);
    expect(row()?.shares).toEqual([]);
    // The same list until it tells again, so that whoever waits for a new one can tell.
    const told = row()?.shares;
    await b.lock.accept();
    expect(row()?.shares).toBe(told);
    await b.lock.look(all);
    expect(row()?.shares).not.toBe(told);
    // Of an earlier visit nothing is said.
    const later = b.page();
    await vi.waitFor(() => expect(later.view.kept).toBe('known'));
    expect(later.view.machines.get('mch_1')?.shares).toBeNull();
  });

  it('are not what another key says in its place', async () => {
    const { b, cp, m, all } = await locked();
    const liar = await LockedMachine.make('mch_1');
    liar.shares = [given];
    cp.machines.set('mch_1', liar);
    await b.lock.look(all);
    expect(b.lock.view.machines.get('mch_1')).toMatchObject({ stands: 'changed', shares: null });
    m.shares = [given];
    cp.machines.set('mch_1', m);
    await b.lock.look(all);
    expect(b.lock.view.machines.get('mch_1')?.shares).toHaveLength(1);
  });
});

describe('a machine that gets the lock late', () => {
  async function late(changes: number) {
    const { b, cp, phone } = await locked();
    // As large as one may be, so that a few are more than one part.
    phone.more = 'x'.repeat(3500);
    for (let i = 0; i < changes; i++) {
      now += 60;
      expect(await b.lock.change({ signOut: true }, phone, listed('mch_1'))).toBe('done');
    }
    now += 60;
    const m = await LockedMachine.make('mch_2');
    cp.machines.set('mch_2', m);
    await b.lock.look(listed('mch_1', 'mch_2'));
    return { b, cp, m, phone };
  }

  it('and forgets half of it on the way is given it once more, and not for ever', async () => {
    const { b, cp, m } = await late(8);
    let parts = 0;
    const forgets = (x: LockedMachine, times: number) => {
      const take = x.take.bind(x);
      x.take = (t) => {
        parts++;
        // For ever, were there no end to it.
        if (parts > 20) return Promise.resolve('refused' as const);
        if (t.first === undefined && times-- > 0) x.offered = null;
        return take(t);
      };
    };
    forgets(m, 1);
    await b.lock.lockMachine('mch_2');
    expect(where(b.lock, 'mch_2')).toBe('locked');
    const whole = parts;
    const next = await LockedMachine.make('mch_3');
    cp.machines.set('mch_3', next);
    forgets(next, Infinity);
    parts = 0;
    expect(await stop(b.lock.lockMachine('mch_3'))).not.toBe('none');
    expect(parts).toBeGreaterThan(1);
    expect(parts).toBeLessThanOrEqual(whole);
  }, 60_000);

  /** Another browser that is in, while this one is. */
  async function another({ b, cp, phone }: Pick<Awaited<ReturnType<typeof late>>, 'b' | 'cp' | 'phone'>) {
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_1', 'pass_required'));
    expect(await c.lock.unlock(phone)).toBe('done');
    b.here();
    return c;
  }

  /** What goes on as the machine takes the first part, and what each start of it then is of. */
  function meanwhile(m: LockedMachine, during: () => Promise<unknown>) {
    const take = m.take.bind(m);
    m.take = async (t) => {
      m.take = take;
      await during();
      return take(t);
    };
    const said: unknown[] = [];
    const begin = m.start.bind(m);
    m.start = (args, asked, shown) => {
      said.push({
        given: must(m.offered).heads.at(-1),
        named: decodeBase64Url(args.head),
        proven: shown.slice(1, 33),
      });
      return begin(args, asked, shown);
    };
    return said;
  }

  it('is started at the first press where a Change arrives on the way, on the lock as it was then, and has the Change after', async () => {
    const w = await late(8);
    const { b, m, phone } = w;
    const c = await another(w);
    const before = must(b.lock.forNew()).head;
    const said = meanwhile(m, async () => {
      c.here();
      const { passkey } = await anotherPasskey(c);
      expect(await c.lock.change({ add: passkey, name: '' }, phone, listed('mch_1'))).toBe('done');
      b.here();
      await b.lock.look(listed('mch_1'));
    });
    expect(await stop(b.lock.lockMachine('mch_2'))).toBe('none');
    const after = must(b.lock.forNew()).head;
    expect(after).not.toEqual(before);
    expect(said).toEqual([{ given: before, named: before, proven: before }]);
    expect(m.state).toBe('on');
    expect(m.chain?.heads.at(-1)).toEqual(after);
  }, 60_000);

  it('is said to be behind where the control plane keeps the Change after the start back, and has it once it does not', async () => {
    const w = await late(8);
    const { b, cp, m, phone } = w;
    const before = must(b.lock.forNew()).head;
    const said = meanwhile(m, () => b.lock.change({ signOut: true }, phone, listed('mch_1')));
    const begin = m.start.bind(m);
    m.start = (...a) => {
      cp.drop = (q) => q.machine_id === 'mch_2' && decodeBase64Url(q.request).length > 69;
      return begin(...a);
    };
    expect(await stop(b.lock.lockMachine('mch_2'))).toBe('silent');
    expect(said).toHaveLength(1);
    expect([m.state, m.chain?.heads.at(-1)]).toEqual(['on', before]);
    expect(where(b.lock, 'mch_2')).toBe('behind');
    cp.drop = () => false;
    await b.lock.look(listed('mch_1', 'mch_2'));
    await quiet();
    expect(where(b.lock, 'mch_2')).toBe('locked');
    expect(m.chain?.heads.at(-1)).toEqual(must(b.lock.forNew()).head);
  }, 60_000);

  it('is started by its own press where another machine was started meanwhile, and a Change came after that', async () => {
    const { b, cp, phone } = await late(8);
    const last = await LockedMachine.make('mch_3');
    cp.machines.set('mch_3', last);
    await b.lock.look(listed('mch_1', 'mch_2', 'mch_3'));
    let reached = () => {};
    const isReached = new Promise<void>((r) => (reached = r));
    const prove = b.lock.operation.bind(b.lock);
    vi.spyOn(b.lock, 'operation').mockImplementation(async (id, a) => {
      if (id === 'mch_2') await isReached;
      else {
        reached();
        expect(await first).toBe('none');
        expect(await b.lock.change({ signOut: true }, phone, listed('mch_1'))).toBe('done');
        // Of any other operation the proof is over the lock as it is now.
        const other = await prove('mch_1', { ...a, key: 'op_other' });
        const shown = await must(cp.machines.get('mch_1')).shown(must(other));
        expect(shown?.slice(1, 33)).toEqual(must(b.lock.forNew()).head);
      }
      return prove(id, a);
    });
    const first = stop(b.lock.lockMachine('mch_2'));
    expect(await stop(b.lock.lockMachine('mch_3'))).toBe('none');
    expect(last.chain?.heads.at(-1)).toEqual(must(b.lock.forNew()).head);
  }, 60_000);

  it('is started also where this browser itself ends every pass on the way, by the pass from before', async () => {
    const { b, m, phone } = await late(8);
    const said = meanwhile(m, () => b.lock.change({ signOut: true }, phone, listed('mch_1')));
    expect(await stop(b.lock.lockMachine('mch_2'))).toBe('none');
    expect(said).toHaveLength(1);
    expect(m.chain?.heads.at(-1)).toEqual(must(b.lock.forNew()).head);
  }, 60_000);

  it('is not started by a pass that another browser ended on the way', async () => {
    const w = await late(8);
    const { b, m, phone } = w;
    const c = await another(w);
    meanwhile(m, async () => {
      c.here();
      expect(await c.lock.change({ signOut: true }, phone, listed('mch_1'))).toBe('done');
      b.here();
      await b.lock.look(listed('mch_1'));
    });
    expect(await stop(b.lock.lockMachine('mch_2'))).toBe('refused');
    expect(m.state).toBe('off');
    expect(await stop(b.lock.lockMachine('mch_2'))).toBe('unlock');
  }, 60_000);

  it('is not started, nor shown a pass, once the lock was taken off by hand everywhere else on the way', async () => {
    const { b, cp, m } = await late(8);
    const shown = vi.spyOn(m, 'shown');
    const said = meanwhile(m, async () => {
      await must(cp.machines.get('mch_1')).unlock();
      await b.lock.look(listed('mch_1'));
      expect(b.lock.view.state).toBe('off');
    });
    expect(await stop(b.lock.lockMachine('mch_2'))).not.toBe('none');
    expect(m.state).toBe('off');
    expect(said).toEqual([]);
    for (const r of shown.mock.results) expect(await r.value).toBeNull();
  }, 60_000);

  it('is not started on a lock that another took the place of on the way', async () => {
    const { b, cp, m } = await late(8);
    const other = await LockedMachine.make('mch_3');
    cp.machines.set('mch_3', other);
    const c = new Browser(cp);
    const phone = new FakeAuthenticator();
    expect(await c.lock.turnOn(phone, 'Lem', listed('mch_3'), go)).toHaveProperty('locked', ['mch_3']);
    b.here();
    meanwhile(m, async () => {
      await b.lock.look(listed('mch_1', 'mch_3'));
      await vi.waitFor(() => expect(where(b.lock, 'mch_3')).toBe('other'));
      expect(await b.lock.unlock(phone, 'mch_3')).toBe('done');
    });
    await stop(b.lock.lockMachine('mch_2'));
    expect(must(b.lock.forNew()).id).toEqual(other.chain?.state.lockId);
    expect(m.state).toBe('off');
  }, 60_000);

  it.each([0, 1])('and had it taken off by hand says so, after %i changes', async (n) => {
    const { b, m } = await late(n);
    const chain = await b.store.chain('u_1');
    if (chain === null) throw new Error('no lock');
    await m.lock(chain.lockId, chain);
    await m.unlock();
    expect(await stop(b.lock.lockMachine('mch_2'))).toBe('ended');
    expect(m.state).toBe('off');
  });
});

describe('a tab of its own', () => {
  const at = { machineId: 'mch_1', resource: 'trm_1' };

  it('is let in by what the machine says now, and not by what it said in another session', async () => {
    const { b, cp, m, all, phone } = await locked();
    // It made its key to seal to anew, and is the same machine.
    const fresh = await m.withLockKey();
    cp.machines.set('mch_1', fresh);
    const { key, pub } = await newTabKey();
    const d = await b.page().delegate(at, pub);
    if (d === null || d === 'off') throw new Error('no handover');
    const shown = await tabLock(readHandover(d.handover), key).answer(ask());
    expect((await fresh.shown(shown ?? ''))?.[0]).toBe(2);

    // Another browser with the same passkey signed the others out.
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_1', 'pass_required'));
    expect(await c.lock.unlock(phone)).toBe('done');
    expect(await c.lock.change({ signOut: true }, phone, all)).toBe('done');
    b.here();
    expect(await stop(b.page().delegate(at, pub))).toBe('unlock');
  });

  it('gets more than the pin for a machine that was not locked in another session and is now', async () => {
    const { b, cp } = await locked();
    const m = await LockedMachine.make('mch_2');
    cp.machines.set('mch_2', m);
    const { pub } = await newTabKey();
    const to = { ...at, machineId: 'mch_2' };
    const before = await b.lock.delegate(to, pub);
    if (before === null || before === 'off') throw new Error('no handover');
    expect(readHandover(before.handover)?.delegation).toBeNull();
    const chain = await b.store.chain('u_1');
    if (chain === null) throw new Error('no chain');
    await m.lock(chain.lockId, chain);
    const after = await b.page().delegate(to, pub);
    if (after === null || after === 'off') throw new Error('no handover');
    expect(readHandover(after.handover)?.delegation).not.toBeNull();
  });

  it('gets nothing from a page that has not heard of the sign-out', async () => {
    const { b } = await locked();
    const { pub } = await newTabKey();
    await forgetPasses(b.store);
    expect(await stop(b.lock.delegate(at, pub))).toBe('storage');
  });

  it('opens what a pane opens once the lock is over', async () => {
    const { b, cp, all, phone } = await locked();
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    const { pub } = await newTabKey();
    expect(await b.lock.delegate(at, pub)).toBe('off');
    cp.machines.set('mch_2', await LockedMachine.make('mch_2'));
    expect(await stop(b.lock.machine('mch_2', null))).toBe('none');
    expect(await b.lock.delegate({ ...at, machineId: 'mch_2' }, pub)).toBeNull();
    // A pin still holds: another key does not make it "off", nor does silence.
    cp.machines.set('mch_1', await LockedMachine.make('mch_1'));
    expect(await stop(b.page().delegate(at, pub))).toBe('identity');
    cp.machines.delete('mch_1');
    expect(await stop(b.page().delegate(at, pub))).toBe('silent');
  });

  it("of a share gets nothing, and none of the owner's machines passes for one", async () => {
    const { b } = await locked();
    const { pub } = await newTabKey();
    expect(await b.lock.delegate({ ...at, machineId: 'mch_9', guest: true }, pub)).toBeNull();
    expect(await stop(b.lock.delegate({ ...at, guest: true }, pub))).toBe('owner');
  });

  it('says the same whatever code it was refused with', async () => {
    for (const code of ['pass_required', 'pass_ended', 'ask_again', 'clock'] as const)
      expect(await stop(tabLock(null, null).refused(code))).toBe('refused');
  });

  it('gets one resource, on the key this browser knows', async () => {
    const { b, m } = await locked();
    const { key, pub } = await newTabKey();
    const d = await b.lock.delegate({ machineId: 'mch_1', resource: 'trm_1' }, pub);
    if (d === null || d === 'off') throw new Error('no handover');
    const h = readHandover(d.handover);
    expect(h).toMatchObject({ accountId: 'u_1', machineId: 'mch_1', resource: 'trm_1' });
    expect(same(h?.tabKey ?? new Uint8Array(), pub)).toBe(true);
    const tab = tabLock(h, key);
    expect(await stop(tab.check(m.hostKey))).toBe('none');
    const liar = await LockedMachine.make('mch_1');
    expect(await stop(tab.check(liar.hostKey))).toBe('identity');
    expect((await m.shown((await tab.answer(ask())) ?? ''))?.[0]).toBe(2);
    expect(await stop(tab.answer(ask('trm_2')))).toBe('refused');
    // After a sign-out it has its pin and nothing to show.
    expect(await tabLock(h, null).answer(ask())).toBe('AA');
    expect(await stop(tabLock(h, null).check(liar.hostKey))).toBe('identity');
  });

  // Planted: a tab handed the machine's list of agent sessions in place of its one terminal or app.
  it('is handed no list of the machine, and takes none', async () => {
    const { b } = await locked();
    const { key, pub } = await newTabKey();
    expect(await stop(b.lock.delegate({ machineId: 'mch_1', resource: 'mch_1' }, pub))).toBe('refused');
    const d = await b.lock.delegate(at, pub);
    if (d === null || d === 'off') throw new Error('no handover');
    const h = readHandover(d.handover);
    if (h === null) throw new Error('no handover');
    const action = 'sessions.list' as never;
    expect(readHandover(writeHandover({ ...h, resource: 'mch_1', action }))).toBeNull();
    const list: ConnectionAsk = { ...ask('mch_1'), action: 'sessions.list' };
    expect(await stop(tabLock(h, key).answer(list))).toBe('refused');
  });

  it('reads nothing but the exact bytes, made for the key inside', async () => {
    const { b } = await locked();
    const [one, two] = [await newTabKey(), await newTabKey()];
    const d = await b.lock.delegate({ machineId: 'mch_1', resource: 'trm_1' }, one.pub);
    if (d === null || d === 'off') throw new Error('no handover');
    expect(readHandover(concat(d.handover, Uint8Array.of(0)))).toBeNull();
    expect(readHandover(d.handover.slice(0, -1))).toBeNull();
    const at = Buffer.from(d.handover).indexOf(Buffer.from(one.pub));
    const h = readHandover(d.handover);
    if (h === null) throw new Error('no handover');
    // No machine has such a key, and none opens an app as a terminal.
    expect(readHandover(writeHandover({ ...h, machineKey: new Uint8Array(32) }))).toBeNull();
    expect(readHandover(writeHandover({ ...h, action: 'app.open' }))).toBeNull();
    const swapped = new Uint8Array(d.handover);
    swapped.set(two.pub, at);
    expect(readHandover(swapped)).toBeNull();
  });

  it('gets only the pin for a machine that is not locked', async () => {
    const { b, m } = await locked('mch_1', 'mch_2');
    await m.unlock();
    await b.lock.look(listed('mch_1'));
    const { pub } = await newTabKey();
    const d = await b.lock.delegate({ machineId: 'mch_1', resource: 'app_1' }, pub);
    if (d === null || d === 'off') throw new Error('no handover');
    expect(readHandover(d.handover)).toMatchObject({ delegation: null, lockKey: null, action: 'app.open' });
  });
});

// A device with these passkeys, as one behaves: it offers what it was asked for by name, or anything it has.
function device(...held: FakeAuthenticator[]) {
  const asked: string[][] = [];
  const touch: FakeAuthenticator['touch'] = async (o) => {
    const ids = (o.allowCredentials ?? []).map((d) => encodeBase64Url(new Uint8Array(d.id as ArrayBuffer)));
    asked.push(ids);
    const one = held.find((p) => ids.length === 0 || ids.includes(encodeBase64Url(p.credentialId)));
    if (one === undefined) throw dismissed();
    return one.touch(o);
  };
  return { touch, asked, held };
}
const nameOf = (p: FakeAuthenticator) => encodeBase64Url(p.credentialId);

// Lock turned on and off in one browser, then on again in another, with another passkey.
async function turnedOnElsewhere(o: Partial<KeeperDeps> = {}) {
  const w = await locked();
  w.b.lock = w.b.page(o);
  expect(await w.b.lock.change({ off: true }, w.phone, w.all)).toBe('done');
  const elsewhere = new Browser(w.cp);
  const iphone = new FakeAuthenticator();
  expect(await elsewhere.lock.turnOn(iphone, 'Lem', w.all, go)).toHaveProperty('locked');
  w.b.here();
  return { ...w, iphone };
}

describe('the passkeys an unlock asks for', () => {
  it('are those of the lock the machine has now, so a device offers none of one that was turned off', async () => {
    const { b, phone: stale, iphone } = await turnedOnElsewhere();
    const mac = device(stale);
    const { touches } = stale;
    expect(await stop(b.lock.heed('mch_1', 'pass_required'))).toBe('unlock');
    for (let i = 0; i < 2; i++) expect(await b.lock.unlock(mac)).toBe('declined');
    expect(stale.touches).toBe(touches);
    mac.held.push(iphone);
    expect(await b.lock.unlock(mac)).toBe('done');
    expect(mac.asked).toEqual(Array(3).fill([nameOf(iphone)]));
    expect(b.lock.view.state).toBe('open');
  });

  it('are those of the lock kept here, once its pass is over', async () => {
    const { b, phone } = await locked();
    now += MAX_LIFE + 1;
    await b.lock.look(listed('mch_1'));
    const mine = device(new FakeAuthenticator(), phone);
    expect(await b.lock.unlock(mine)).toBe('done');
    expect(mine.asked).toEqual([[nameOf(phone)]]);
  });

  it('are those of the lock a browser that knows none is shown, from the first press on', async () => {
    const { cp, phone: stale, iphone } = await turnedOnElsewhere();
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_1', 'pass_required'));
    const mac = device(stale);
    const { touches } = stale;
    expect(await c.lock.unlock(mac)).toBe('declined');
    expect(stale.touches).toBe(touches);
    mac.held.push(iphone);
    expect(await c.lock.unlock(mac)).toBe('done');
    expect(mac.asked).toEqual([[nameOf(iphone)], [nameOf(iphone)]]);
  });

  it('are those of the lock alone on a device that has one of an older lock beside it', async () => {
    const { b, cp, phone: stale, iphone } = await turnedOnElsewhere();
    const mac = device(stale, iphone);
    const { touches } = stale;
    const cold = new Browser(cp);
    for (const { lock } of [b, cold]) {
      expect(await stop(lock.heed('mch_1', 'pass_required'))).toBe('unlock');
      expect(await lock.unlock(mac)).toBe('done');
    }
    expect(mac.asked).toEqual([[nameOf(iphone)], [nameOf(iphone)]]);
    expect(stale.touches).toBe(touches);
  });

  // As an authenticator may, by the letter of the specification.
  const silent = (p: FakeAuthenticator) => {
    const asked: number[] = [];
    const touch: FakeAuthenticator['touch'] = async (o) => {
      const named = o.allowCredentials?.length ?? 0;
      asked.push(named);
      const a = await p.touch(o);
      return named === 0 ? a : { ...a, response: { ...a.response, userHandle: null } };
    };
    return { touch, asked };
  };

  it('need one press of a passkey that signed for the lock, though it does not say which it is of', async () => {
    const { b, cp, iphone } = await turnedOnElsewhere();
    const key = silent(iphone);
    expect(await stop(b.lock.heed('mch_1', 'pass_required'))).toBe('unlock');
    expect(await b.lock.unlock(key)).toBe('done');
    const cold = new Browser(cp);
    await stop(cold.lock.heed('mch_1', 'pass_required'));
    expect(await cold.lock.unlock(key)).toBe('done');
    expect(key.asked).toEqual([1, 1]);
  });

  it('are any on the one press after a passkey that showed nothing of its lock', async () => {
    const { cp, b, phone, all } = await locked();
    const { passkey, phone: later } = await anotherPasskey(b);
    expect(await b.lock.change({ add: passkey, name: '' }, phone, all)).toBe('done');
    const cold = new Browser(cp);
    await stop(cold.lock.heed('mch_1', 'pass_required'));
    const key = silent(later);
    expect(await cold.lock.unlock(key)).toBe('again');
    expect(cold.lock.view.state).toBe('locked');
    expect(await cold.store.chain('u_1')).toBeNull();
    later.refuse = true;
    expect(await cold.lock.unlock(key)).toBe('declined');
    expect(await cold.lock.unlock(key)).toBe('again');
    expect(await cold.lock.unlock(key)).toBe('done');
    expect(key.asked).toEqual([2, 0, 2, 0]);
  });

  it("are never enough for a lock made up around the owner's own passkey", async () => {
    const { b, cp, iphone } = await turnedOnElsewhere();
    const own = await cp.machines.get('mch_1')?.chain?.state.passkeys[0];
    if (own === undefined) throw new Error('no passkey');
    const theirs = await makeLock({ now, extra: [own] });
    const liar = await LockedMachine.make('mch_2');
    await liar.lock(theirs.lockId, theirs.history);
    cp.machines.set('mch_2', liar);
    expect(await stop(b.lock.heed('mch_2', 'pass_required'))).toBe('unlock');
    expect(await b.lock.unlock(silent(iphone), 'mch_2')).toBe('again');
    expect(b.lock.view.state).toBe('locked');
    expect((await b.store.chain('u_1'))?.lockId).not.toEqual(theirs.lockId);
    // Asked for any, it says whose it is.
    expect(await b.lock.unlock(silent(iphone), 'mch_2')).toBe('other-passkey');
  });

  it('are not enough where another host had the passkey sign for a lock it made up', async () => {
    const { b, cp, iphone } = await turnedOnElsewhere();
    const own = cp.machines.get('mch_1')?.chain?.state.passkeys[0];
    if (own === undefined) throw new Error('no passkey');
    const [app, sibling] = ['https://app.lem.test', 'https://sibling.app.lem.test'];
    const lock = await newLock();
    const { lockId } = lock;
    const browser = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'sign',
      'verify',
    ]);
    const browserKey = new Uint8Array(await crypto.subtle.exportKey('raw', browser.publicKey));
    const pass = { lockId, accountId: 'u_1', browserKey, issuedAt: now, notAfter: now + 60, epoch: lockId };
    const state = {
      lockId,
      accountId: 'u_1',
      rpId: 'app.lem.test',
      origins: [app, sibling],
      passkeys: [own],
      pass,
    };
    const { touch } = silent(iphone);
    iphone.origin = sibling;
    const first = await begin(state, touch);
    iphone.origin = app;
    const liar = await LockedMachine.make('mch_2');
    await liar.lock(lockId, { first, genesis: await lock.genesis(encodeFirst(state)), changes: [] });
    cp.machines.set('mch_2', liar);
    expect(await stop(b.lock.heed('mch_2', 'pass_required'))).toBe('unlock');
    expect(await b.lock.unlock({ touch }, 'mch_2')).toBe('again');
    expect((await b.store.chain('u_1'))?.lockId).not.toEqual(lockId);
  });

  it('move on to the next lock that is shown where a device has none of those asked for', async () => {
    const { cp, phone, m } = await locked('mch_1');
    const theirs = await makeLock({ now });
    const liar = await LockedMachine.make('mch_2');
    await liar.lock(theirs.lockId, theirs.history);
    cp.machines.set('mch_2', liar);
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_2', 'pass_required'));
    await stop(c.lock.heed(m.id, 'pass_required'));
    const mine = device(phone);
    expect(await c.lock.unlock(mine)).toBe('declined');
    expect(await c.lock.unlock(mine)).toBe('done');
    expect(mine.asked).toEqual([[nameOf(theirs.phone)], [nameOf(phone)]]);
  });

  it('stay with the lock that a passkey said nothing of, for the press that asks for any', async () => {
    const { cp, b, phone, all } = await locked();
    const { passkey, phone: later } = await anotherPasskey(b);
    expect(await b.lock.change({ add: passkey, name: '' }, phone, all)).toBe('done');
    const theirs = await makeLock({ now });
    const liar = await LockedMachine.make('mch_2');
    await liar.lock(theirs.lockId, theirs.history);
    cp.machines.set('mch_2', liar);
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_1', 'pass_required'));
    await stop(c.lock.heed('mch_2', 'pass_required'));
    const key = silent(later);
    expect(await c.lock.unlock(key)).toBe('again');
    expect(await c.lock.unlock(key)).toBe('done');
    expect(key.asked).toEqual([2, 0]);
  });

  it('are those of the lock that another tab joined, though a machine showed this one another', async () => {
    const { cp, phone } = await locked();
    const theirs = await makeLock({ now });
    const liar = await LockedMachine.make('mch_2');
    await liar.lock(theirs.lockId, theirs.history);
    cp.machines.set('mch_2', liar);
    const c = new Browser(cp);
    const other = c.page();
    await stop(c.lock.heed('mch_2', 'pass_required'));
    await stop(other.heed('mch_1', 'pass_required'));
    expect(await other.unlock(phone)).toBe('done');
    c.store.wrote();
    await quiet();
    await c.lock.look(listed('mch_1'));
    const mine = device(phone);
    expect(await c.lock.unlock(mine)).toBe('done');
    expect(mine.asked).toEqual([[nameOf(phone)]]);
  });

  it('are asked for once one machine has answered, though another is away', async () => {
    const { b, cp, phone } = await locked('mch_1', 'mch_2');
    await b.store.forgetMe();
    cp.machines.delete('mch_1');
    const next = b.page();
    await quiet();
    expect(await next.unlock(phone)).toBe('done');
  });

  it('move on from a lock that has the right ID with a wrong key', async () => {
    const { cp, b, phone, m } = await locked('mch_1');
    const [own] = b.lock.view.passkeys;
    if (own === undefined) throw new Error('no passkey');
    const theirs = await makeLock({ now });
    const forged = await makeLock({ now, extra: [{ ...theirs.passkey, credentialId: own.credentialId }] });
    const liar = await LockedMachine.make('mch_2');
    await liar.lock(forged.lockId, forged.history);
    cp.machines.set('mch_2', liar);
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_2', 'pass_required'));
    await stop(c.lock.heed(m.id, 'pass_required'));
    expect(await c.lock.unlock(silent(phone))).toBe('removed');
    expect(await c.lock.unlock(silent(phone))).toBe('done');
  });
});

describe('a passkey that only the browser it was made in has', () => {
  const chromium = Uint8Array.from(Buffer.from('b53976664885aa6bcebfe52262a439a2', 'hex'));

  it.each([
    ['is all there is', false, 'elsewhere'],
    ['can sync', true, 'declined'],
  ] as const)('%s, when none was used', async (_, syncable, outcome) => {
    const { cp } = await world();
    const mac = Object.assign(new FakeAuthenticator(), { aaguid: chromium, syncable });
    expect(await new Browser(cp).lock.turnOn(mac, 'Lem', listed('mch_1'), go)).toHaveProperty('locked');
    const cold = new Browser(cp);
    await stop(cold.lock.heed('mch_1', 'pass_required'));
    expect(await cold.lock.unlock(device())).toBe(outcome);
  });

  it('is not somewhere else in the browser that used it last, nor in the one it was made in', async () => {
    const { cp } = await world();
    const b = new Browser(cp);
    const mac = Object.assign(new FakeAuthenticator(), { aaguid: chromium, syncable: false });
    expect(await b.lock.turnOn(mac, 'Lem', listed('mch_1'), go)).toHaveProperty('locked');
    now += MAX_LIFE + 1;
    expect(await b.lock.unlock(device())).toBe('declined');
    const cold = new Browser(cp);
    await stop(cold.lock.heed('mch_1', 'pass_required'));
    expect(await cold.lock.unlock(device())).toBe('elsewhere');
    keepTransports({ credentialId: mac.credentialId, transports: 32 });
    expect(await cold.lock.unlock(device())).toBe('declined');
  });

  it('is not all there is with another beside it', async () => {
    const { cp } = await world();
    const b = new Browser(cp);
    const mac = Object.assign(new FakeAuthenticator(), { aaguid: chromium, syncable: false });
    expect(await b.lock.turnOn(mac, 'Lem', listed('mch_1'), go)).toHaveProperty('locked');
    const { passkey } = await anotherPasskey(b);
    expect(await b.lock.change({ add: passkey, name: '' }, mac, listed('mch_1'))).toBe('done');
    expect(b.lock.view.passkeys.map((p) => p.usedHere)).toEqual([true, false]);
    const cold = new Browser(cp);
    await stop(cold.lock.heed('mch_1', 'pass_required'));
    expect(await cold.lock.unlock(device())).toBe('declined');
  });
});

describe('the password manager is told of a passkey', () => {
  it('of a lock that was turned off, once every machine is off', async () => {
    const { b, cp, machines, all, phone } = await locked('mch_1', 'mch_2');
    const [own] = b.lock.view.passkeys;
    const two = machines[1];
    if (own === undefined || two === undefined) throw new Error('no passkey');
    const gone = vi.fn();
    const lock = b.page({ gone });
    lock.online(all);
    cp.machines.delete('mch_2');
    expect(await lock.change({ off: true }, phone, all)).toBe('done');
    await quiet();
    expect(lock.view.state).toBe('off');
    expect(gone).not.toHaveBeenCalled();
    cp.machines.set('mch_2', two);
    await lock.look(all);
    await vi.waitFor(() => expect(two.state).toBe('off'));
    await vi.waitFor(() => expect(gone).toHaveBeenCalledExactlyOnceWith(own.credentialId));
    await lock.look(all);
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it('not while a machine on the list was never heard here', async () => {
    const { b, all, phone } = await locked();
    const gone = vi.fn();
    const lock = b.page({ gone });
    lock.online([...all, { machine_id: 'mch_9', online: false } as unknown as MachineSummary]);
    expect(await lock.change({ off: true }, phone, all)).toBe('done');
    await quiet();
    expect(lock.view.state).toBe('off');
    expect(gone).not.toHaveBeenCalled();
  });

  it('not of a lock that only the machines have dropped: others may be left off the list', async () => {
    const { b, m, all } = await locked();
    const gone = vi.fn();
    const lock = b.page({ gone });
    lock.online(all);
    await m.unlock();
    await lock.look(all);
    await vi.waitFor(() => expect(lock.view.state).toBe('off'));
    await quiet();
    expect(gone).not.toHaveBeenCalled();
  });

  it('that another browser removed', async () => {
    const { b, cp, phone, all } = await locked();
    const { passkey } = await anotherPasskey(b);
    expect(await b.lock.change({ add: passkey, name: '' }, phone, all)).toBe('done');
    const gone = vi.fn();
    const lock = b.page({ gone });
    lock.online(all);
    await lock.look(all);
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_1', 'pass_required'));
    expect(await c.lock.unlock(phone)).toBe('done');
    expect(gone).not.toHaveBeenCalled();
    expect(await c.lock.change({ remove: passkey.credentialId }, phone, all)).toBe('done');
    b.here();
    await lock.look(all);
    await vi.waitFor(() => expect(gone).toHaveBeenCalledExactlyOnceWith(passkey.credentialId));
  });

  // A lock with a second passkey in it, and a page that is about to take it out.
  async function removing() {
    const w = await locked('mch_1', 'mch_2');
    const { passkey } = await anotherPasskey(w.b);
    expect(await w.b.lock.change({ add: passkey, name: '' }, w.phone, w.all)).toBe('done');
    const gone = vi.fn();
    const lock = w.b.page({ gone });
    lock.online(w.all);
    await lock.look(w.all);
    const remove = () => lock.change({ remove: passkey.credentialId }, w.phone, w.all);
    return { ...w, passkey, gone, lock, remove };
  }

  it('that was removed, once every machine has signed for that', async () => {
    const { cp, machines, all, passkey, gone, lock, remove } = await removing();
    const [, two] = machines;
    if (two === undefined) throw new Error('no machine');
    cp.drop = (q) => q.machine_id === 'mch_2';
    expect(await remove()).toBe('done');
    await quiet();
    expect(two.chain?.state.passkeys).toHaveLength(2);
    expect(gone).not.toHaveBeenCalled();
    cp.drop = () => false;
    await lock.look(all);
    await vi.waitFor(() => expect(gone).toHaveBeenCalledExactlyOnceWith(passkey.credentialId));
    expect(two.chain?.state.passkeys).toHaveLength(1);
  });

  it("that was removed, not while another account's lock is on in this browser", async () => {
    const { all, passkey, gone, lock, remove } = await removing();
    localStorage.setItem('lem.lock.v1:u_2', 'on');
    expect(await remove()).toBe('done');
    await quiet();
    expect(gone).not.toHaveBeenCalled();
    localStorage.removeItem('lem.lock.v1:u_2');
    await lock.look(all);
    await vi.waitFor(() => expect(gone).toHaveBeenCalledExactlyOnceWith(passkey.credentialId));
  });

  it('that was removed, not while a machine is on the list that was never heard here', async () => {
    const { all, gone, lock, remove } = await removing();
    lock.online([...all, ...listed('mch_9')]);
    expect(await remove()).toBe('done');
    await quiet();
    expect(gone).not.toHaveBeenCalled();
  });

  it('that was removed, not while a machine that left the list may still take it', async () => {
    const { cp, all, passkey, gone, lock, remove } = await removing();
    lock.online(listed('mch_1'));
    cp.drop = (q) => q.machine_id === 'mch_2';
    expect(await remove()).toBe('done');
    await quiet();
    expect(gone).not.toHaveBeenCalled();
    cp.drop = () => false;
    await lock.look(all);
    await vi.waitFor(() => expect(gone).toHaveBeenCalledExactlyOnceWith(passkey.credentialId));
  });

  it('that was removed, on a later page not by what is remembered of a machine that is silent', async () => {
    const { b, cp, all, gone, lock, remove } = await removing();
    lock.online([]);
    expect(await remove()).toBe('done');
    await quiet();
    expect(gone).not.toHaveBeenCalled();
    cp.drop = (q) => q.machine_id === 'mch_2';
    const next = b.page({ gone });
    next.online(all);
    await next.look(all);
    await quiet();
    expect(where(next, 'mch_2')).toBe('offline');
    expect(gone).not.toHaveBeenCalled();
    cp.drop = () => false;
    await next.look(all);
    await vi.waitFor(() => expect(gone).toHaveBeenCalledTimes(1));
  });

  it('that was removed, not while another machine answers in the place of one', async () => {
    const { b, cp, machines, all, gone, lock, remove } = await removing();
    const [, two] = machines;
    if (two === undefined) throw new Error('no machine');
    lock.online([]);
    expect(await remove()).toBe('done');
    cp.machines.set('mch_2', await LockedMachine.make('mch_2'));
    const next = b.page({ gone });
    next.online(all);
    await next.look(all);
    await quiet();
    expect(gone).not.toHaveBeenCalled();
    cp.machines.set('mch_2', two);
    await next.look(all);
    await vi.waitFor(() => expect(gone).toHaveBeenCalledTimes(1));
  });

  it('that was removed, not once another page has put it back', async () => {
    const { b, cp, phone, all, passkey, gone, lock, remove } = await removing();
    localStorage.setItem('lem.lock.v1:u_2', 'on');
    expect(await remove()).toBe('done');
    await quiet();
    localStorage.removeItem('lem.lock.v1:u_2');
    const other = b.page();
    other.online(all);
    await other.look(all);
    cp.drop = (q) => q.machine_id === 'mch_1';
    expect(await other.change({ add: passkey, name: '' }, phone, all)).toBe('done');
    other.close();
    cp.drop = () => false;
    await stop(lock.heed('mch_1', 'machine_behind'));
    await quiet();
    expect(where(lock, 'mch_2')).toBe('locked');
    expect(gone).not.toHaveBeenCalled();
  });

  it('not once there is another lock, whichever passkey answers', async () => {
    const gone = vi.fn();
    const { b, all, phone: stale, iphone } = await turnedOnElsewhere({ gone });
    gone.mockClear();
    b.lock = b.page({ gone });
    b.lock.online(all);
    await b.lock.look(all);
    // It answers though it was not asked for.
    expect(await b.lock.unlock(stale)).toBe('other-passkey');
    expect(await b.lock.unlock(iphone)).toBe('done');
    await b.lock.look(all);
    await quiet();
    expect(gone).not.toHaveBeenCalled();
  });

  it('that was removed before, not once this browser has heard of another lock', async () => {
    const { b, cp, phone, all } = await locked();
    const { passkey } = await anotherPasskey(b);
    expect(await b.lock.change({ add: passkey, name: '' }, phone, all)).toBe('done');
    expect(await b.lock.change({ remove: passkey.credentialId }, phone, all)).toBe('done');
    const before = vi.fn();
    const old = b.page({ gone: before });
    old.online(all);
    await old.look(all);
    await vi.waitFor(() => expect(before).toHaveBeenCalledExactlyOnceWith(passkey.credentialId));
    const c = new Browser(cp);
    await stop(c.lock.heed('mch_1', 'pass_required'));
    expect(await c.lock.unlock(phone)).toBe('done');
    expect(await c.lock.change({ off: true }, phone, all)).toBe('done');
    expect(await c.lock.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toHaveProperty('locked');
    b.here();
    await old.look(all);
    await vi.waitFor(() => expect(where(old)).toBe('other'));
    const gone = vi.fn();
    const next = b.page({ gone });
    next.online(all);
    await vi.waitFor(() => expect(next.view.kept).toBe('known'));
    await next.look(all);
    await quiet();
    expect(gone).not.toHaveBeenCalled();
  });

  it('never for having answered: whoever makes up a lock would have the good one deleted', async () => {
    const { cp, b: first, phone, m, all } = await locked();
    const [own] = first.lock.view.passkeys;
    if (own === undefined) throw new Error('no passkey');
    const theirs = await makeLock({ now, extra: [own] });
    const liar = await LockedMachine.make('mch_1');
    await liar.lock(theirs.lockId, theirs.history);
    cp.machines.set('mch_1', liar);
    const gone = vi.fn();
    const c = new Browser(cp, { gone });
    c.lock.online(all);
    await stop(c.lock.heed('mch_1', 'pass_required'));
    for (let i = 0; i < 2; i++) expect(await c.lock.unlock(phone)).toBe('other-passkey');
    await quiet();
    expect(gone).not.toHaveBeenCalled();
    cp.machines.set('mch_1', m);
  });
});

describe('the passkeys of a lock are called old', () => {
  const called = () => {
    const old = vi.fn<(lockId: Uint8Array, at: number | null) => void>();
    return { old, ids: () => old.mock.calls.map(([id]) => encodeBase64Url(id)) };
  };
  const idAt = (w: Awaited<ReturnType<typeof world>>) => {
    const id = w.m.chain?.state.lockId;
    if (id === undefined) throw new Error('no lock');
    return encodeBase64Url(id);
  };

  it('once it is turned off and every machine has answered, with the day where it was done', async () => {
    const w = await locked('mch_1', 'mch_2');
    const { b, cp, machines, all, phone } = w;
    const id = idAt(w);
    const { old, ids } = called();
    const lock = b.page({ old });
    lock.online(all);
    await lock.look(all);
    await quiet();
    expect(old).not.toHaveBeenCalled();
    const [, two] = machines;
    if (two === undefined) throw new Error('no machine');
    cp.machines.delete('mch_2');
    expect(await lock.change({ off: true }, phone, all)).toBe('done');
    await quiet();
    expect(old).not.toHaveBeenCalled();
    cp.machines.set('mch_2', two);
    await lock.look(all);
    await vi.waitFor(() => expect(ids()).toEqual([id]));
    expect(old.mock.calls[0]?.[1]).toBe(now);
    // Again on the next page: a password manager may not have been there.
    const next = called();
    const page = b.page({ old: next.old });
    page.online(all);
    await page.look(all);
    await vi.waitFor(() => expect(next.ids()).toEqual([id]));
  });

  it('not while a machine that answers is still under it', async () => {
    const w = await locked('mch_1', 'mch_2');
    const [, two] = w.machines;
    if (two === undefined) throw new Error('no machine');
    const { old, ids } = called();
    const lock = w.b.page({ old });
    lock.online(w.all);
    const take = two.take.bind(two);
    two.take = async () => 'refused';
    expect(await lock.change({ off: true }, w.phone, w.all)).toBe('done');
    await lock.look(w.all);
    await quiet();
    expect(two.state).toBe('on');
    expect(old).not.toHaveBeenCalled();
    two.take = take;
    now += 60;
    await lock.look(w.all);
    await vi.waitFor(() => expect(ids()).toHaveLength(1));
    expect(two.state).toBe('off');
  });

  it('in a browser that learns it from the machines, before it turns Lock on again', async () => {
    const w = await locked();
    const id = idAt(w);
    expect(await w.b.lock.change({ off: true }, w.phone, w.all)).toBe('done');
    const { old, ids } = called();
    const other = new Browser(w.cp, { old });
    other.lock.online(w.all);
    await other.lock.look(w.all);
    await vi.waitFor(() => expect(old.mock.calls.map(([, at]) => at)).toEqual([null]));
    expect(ids()).toEqual([id]);
    expect(await other.lock.turnOn(new FakeAuthenticator(), 'Lem', w.all, go)).toHaveProperty('locked');
    await other.lock.look(w.all);
    await quiet();
    expect(ids()).toEqual([id]);
  });

  it('and never those of the lock that is on beside it', async () => {
    const w = await turnedOnElsewhere();
    const live = idAt(w);
    const { old, ids } = called();
    const lock = w.b.page({ old });
    lock.online(w.all);
    await lock.look(w.all);
    expect(await lock.unlock(w.iphone)).toBe('done');
    await lock.look(w.all);
    await vi.waitFor(() => expect(old).toHaveBeenCalled());
    await quiet();
    expect(ids()).toHaveLength(1);
    expect(ids()).not.toContain(live);
  });

  it('not where only the machines say that it is off', async () => {
    const { b, m, all } = await locked();
    const { old } = called();
    const lock = b.page({ old });
    lock.online(all);
    await m.unlock();
    await lock.look(all);
    await vi.waitFor(() => expect(lock.view.state).toBe('off'));
    await quiet();
    expect(old).not.toHaveBeenCalled();
  });

  it("nor by a Change that no passkey of the lock signed, or another account's lock", async () => {
    const w = await locked();
    const { phone, all, b, m } = w;
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    const chain = m.chain;
    const real = chain?.changes[0];
    if (chain === null || real === undefined) throw new Error('no Change');
    const forged = new Uint8Array(real);
    forged[forged.length - 1] = (forged.at(-1) ?? 0) ^ 1;
    const { old } = called();
    const other = new Browser(w.cp, { old });
    m.chain = { ...chain, changes: [forged] };
    other.lock.online(all);
    await other.lock.look(all);
    await quiet();
    const stranger = new Browser(w.cp, { old, accountId: 'u_2' });
    m.chain = chain;
    stranger.lock.online(all);
    await stranger.lock.look(all).catch(() => {});
    await quiet();
    expect(old).not.toHaveBeenCalled();
  });
});
