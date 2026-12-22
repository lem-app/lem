// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { encodeBase64Url, humanFingerprint } from '@lem/runtime/lem-protocol.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineSummary } from '@/api/types';
import {
  fakeLock,
  FakeAuthenticator,
  FakeControlPlane,
  LockedMachine,
  lockPage,
  makeLock,
  memoryStorage,
  MemoryLockStore,
} from '@/test-lock';
import { hasPass } from './changes';
import { concat, same } from './codec';
import type { LockKeeper } from './core';
import { forMachine, LockStop, type KeeperDeps, type LockView, type Stop } from './keeper';
import { createdPasskey } from './passkey';
import { MAX_LIFE } from './state';
import { flagOf, forgetPasses } from './store';
import { readHandover, tabLock, newTabKey, writeHandover, type ConnectionAsk } from './tab';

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
const ask = (resource = 'trm_1'): ConnectionAsk => ({
  cid: 'cid_1',
  permit: 'permit',
  resource,
  action: 'terminal.attach',
  hostFingerprint: new Uint8Array(32).fill(1),
  browserFingerprint: new Uint8Array(32).fill(2),
});

beforeEach(() => {
  now = 1_800_000_000;
  vi.stubGlobal('localStorage', memoryStorage());
});

// Each browser has its own storage; the page that is asked next is the one whose storage is in place.
class Browser {
  readonly storage = memoryStorage();
  readonly store = new MemoryLockStore();
  lock: LockKeeper;
  readonly cp: FakeControlPlane;

  constructor(cp: FakeControlPlane, o: Partial<KeeperDeps> = {}) {
    this.cp = cp;
    this.here();
    this.lock = this.page(o);
  }

  here(): this {
    vi.stubGlobal('localStorage', this.storage);
    return this;
  }

  page(o: Partial<KeeperDeps> = {}): LockKeeper {
    return lockPage(this.cp, { store: this.store, clock, ...o });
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
  expect(await b.lock.turnOn(phone, 'Lem', all, (again) => again())).toBe('done');
  return { ...w, b, phone, all };
}

const go = (again: () => void) => again();

// A request with Changes in it.
const handed = (q: { request: string }) => q.request.length > 92;

async function anotherPasskey(b: Browser, phone = new FakeAuthenticator()) {
  phone.credentialId.set(crypto.getRandomValues(new Uint8Array(16)));
  return { phone, passkey: createdPasskey(await phone.create(b.lock.newPasskey('Lem')), now) };
}

describe('with Lock off', () => {
  it('asks nobody, stores nothing, reads nothing and shows no dialog', async () => {
    const { cp } = await world();
    const store = new MemoryLockStore();
    const touched: string[] = [];
    const watched = new Proxy(store, {
      get: (t, k: keyof MemoryLockStore) => {
        if (k !== 'watch') touched.push(k);
        return t[k];
      },
    });
    const lock = lockPage(cp, { store: watched, clock });
    const key = { pub: encodeBase64Url(new Uint8Array(32)), key_version: 1 };
    expect(await lock.machine('mch_1', null)).toBeNull();
    // Whatever key the control plane names: the page goes by it as it always has.
    expect(await lock.machine('mch_1', key)).toBeNull();
    expect(await lock.connection('mch_1', ask())).toBe('AA');
    expect(await lock.secret('mch_1', new Uint8Array(65))).toBe('AA');
    await lock.tend('mch_1');
    expect(lock.view).toMatchObject({ state: 'off', known: false, account: false });
    expect(cp.requests).toHaveLength(0);
    expect(touched).toEqual([]);
    expect(Object.keys(localStorage)).toEqual([]);
    expect(await lockPage(cp, { store, clock, offered: false }).connection('mch_1', ask())).toBeUndefined();
  });

  it('a refusal the control plane made up shows no card', async () => {
    const { cp } = await world();
    const { lock } = new Browser(cp);
    expect(await stop(lock.heed('mch_1', 'pass_required'))).toBe('refused');
    expect(lock.view.state).toBe('off');
  });
});

describe('turning Lock on', () => {
  it('takes two touches and locks every machine that is there', async () => {
    const { b, phone, machines } = await locked('mch_1', 'mch_2');
    expect(phone.touches).toBe(1);
    for (const m of machines) {
      expect(m.state).toBe('on');
      expect(b.lock.view.machines.get(m.id)?.stands).toBe('locked');
      expect(m.endorsement).not.toBeNull();
    }
    expect(b.lock.view).toMatchObject({ state: 'open', known: true, pending: null });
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
    expect(b.lock.view).toMatchObject({ state: 'off', known: false });
    const create = vi.spyOn(phone, 'create');
    expect(await b.lock.turnOn(phone, 'Lem', listed('mch_1'), (again) => again())).toBe('done');
    expect(create).not.toHaveBeenCalled();
    expect(m.state).toBe('on');
  });

  it('makes no second lock beside one that a machine shows', async () => {
    const { cp } = await locked();
    const b = new Browser(cp);
    const phone = new FakeAuthenticator();
    expect(await b.lock.turnOn(phone, 'Lem', listed('mch_1'), (again) => again())).toBe('locked');
    expect(phone.touches).toBe(0);
  });

  it('pins only the machines it was shown a list of', async () => {
    const { cp } = await world('mch_1', 'mch_2');
    const b = new Browser(cp);
    await b.lock.look(listed('mch_1', 'mch_2'));
    await b.lock.turnOn(new FakeAuthenticator(), 'Lem', listed('mch_1'), (again) => again());
    expect(b.lock.view.machines.get('mch_1')?.stands).toBe('locked');
    expect(b.lock.view.machines.get('mch_2')?.stands).toBe('key');
    expect(await stop(b.lock.machine('mch_2', null))).toBe('key');
  });

  it('is off again at a machine that lost its lock, and never by the word of another key', async () => {
    const { b, cp, m } = await locked();
    const liar = await LockedMachine.make('mch_1');
    cp.machines.set('mch_1', liar);
    await b.lock.look(listed('mch_1'));
    expect(b.lock.view.machines.get('mch_1')?.stands).toBe('key');
    expect(b.lock.view.mayRetire).toBe(false);
    cp.machines.set('mch_1', m);
    m.unlock();
    await b.lock.look(listed('mch_1'));
    expect(b.lock.view.machines.get('mch_1')?.stands).toBe('unlocked');
    expect(b.lock.view.mayRetire).toBe(true);
    // Nor does what it signed once count when another answers in its place.
    cp.machines.set('mch_1', liar);
    const later = b.page();
    await later.look(listed('mch_1'));
    expect(later.view.mayRetire).toBe(false);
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

  it('goes to no machine that nobody vouches for, until its code was compared', async () => {
    const { cp, phone, m } = await locked();
    m.endorsement = null;
    const b = new Browser(cp);
    await stop(b.lock.heed('mch_1', 'pass_required'));
    await b.lock.unlock(phone);
    expect(await stop(b.lock.machine('mch_1', m.hostKey))).toBe('key');
    const stranger = await LockedMachine.make('mch_9');
    expect(await b.lock.trust('mch_1', await humanFingerprint(stranger.machineKey))).toBe(false);
    expect(await b.lock.trust('mch_1', '')).toBe(false);
    const code = (await humanFingerprint(m.machineKey)).toLowerCase().replaceAll('-', ' ');
    expect(await b.lock.trust('mch_1', code)).toBe(true);
    expect(await stop(b.lock.machine('mch_1', m.hostKey))).toBe('none');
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
    expect(await stop(b.lock.machine('mch_1', liar.hostKey))).toBe('key');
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
    expect(await stop(b.lock.machine('mch_1', old.hostKey))).toBe('key');
    // Not even worth a question: only a later key can take this one's place.
    expect(b.cp.requests).toHaveLength(asked);
    for (const keyVersion of [1, 2]) {
      const liar = await LockedMachine.make('mch_1', { keyVersion });
      expect(await stop(b.lock.machine('mch_1', liar.hostKey))).toBe('key');
      b.cp.machines.set('mch_1', liar);
      expect(await stop(b.lock.machine('mch_1', liar.hostKey))).toBe('key');
      b.cp.machines.set('mch_1', m);
    }
  });

  it('holds for a machine offered as a share, or under another account', async () => {
    const { b, cp } = await locked();
    expect(await stop(b.lock.machine('mch_1', null, true))).toBe('key');
    expect(await stop(b.lock.machine('mch_7', null, true))).toBe('none');
    const other = b.page({ accountId: 'u_2' });
    expect(await stop(other.machine('mch_7', null))).toBe('account');
    expect(other.view.account).toBe(true);
    await other.accept();
    expect(await stop(other.machine('mch_7', null))).toBe('none');
    expect(await stop(other.machine('mch_1', null))).toBe('key');
    expect(cp.requests.some((q) => q.machine_id === 'mch_7')).toBe(false);
  });

  it('is shown nothing sealed to another', async () => {
    const { b, m } = await locked();
    const lock = await b.lock.connection('mch_1', ask());
    const plain = await m.shown(lock ?? '');
    expect(plain?.[0]).toBe(1);
    expect(await stop(b.lock.connection('mch_2', ask()))).toBe('key');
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
    if (kept !== null) await b.store.keepMe('u_1', kept);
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
    expect(await b.lock.change({ add: passkey }, phone, all)).toBe('done');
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

  it('reaches a machine that was away, which would still take the removed passkey until then', async () => {
    const { b, cp, machines, all, phone } = await locked('mch_1', 'mch_2');
    const { passkey } = await anotherPasskey(b);
    await b.lock.change({ add: passkey }, phone, all);
    const away = machines[1];
    if (away === undefined) throw new Error('no machine');
    cp.machines.delete('mch_2');
    const gone = vi.fn();
    const lock = b.page({ gone });
    expect(await lock.change({ remove: passkey.credentialId }, phone, listed('mch_1'))).toBe('done');
    expect(gone).toHaveBeenCalledExactlyOnceWith(passkey.credentialId);
    expect(lock.view.machines.get('mch_2')).toMatchObject({ stands: 'behind', acceptsRemoved: true });
    expect(lock.view.passkeys.find((p) => p.state === 'removed')?.acceptedBy).toEqual(['mch_2']);
    cp.machines.set('mch_2', away);
    expect(await stop(lock.heed('mch_2', 'machine_behind'))).toBe('none');
    expect(away.chain?.state.passkeys).toHaveLength(1);
    expect(lock.view.passkeys).toHaveLength(1);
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
    expect(b.lock.view).toMatchObject({ state: 'off', known: true });
    expect(await b.lock.machine('mch_1', null)).toBeNull();
    const { pub } = await newTabKey();
    expect(await b.lock.delegate({ machineId: 'mch_1', resource: 'trm_1' }, pub)).toBe('off');
    expect(await b.lock.turnOn(new FakeAuthenticator(), 'Lem', all, (again) => again())).toBe('done');
    expect(m.chain?.state.locked).toBe(true);
  });
});

describe('a lock nobody can open any more', () => {
  it('gives way to a new one when a machine that had it signed that it is off, and none says on', async () => {
    const { b, cp, machines, all, phone: lostOne } = await locked('mch_1', 'mch_2');
    const [one, two] = machines;
    const old = one?.chain?.state.lockId ?? new Uint8Array();
    one?.unlock();
    await b.lock.look(all);
    expect(b.lock.view.mayRetire).toBe(false);
    const phone = new FakeAuthenticator();
    expect(await b.lock.turnOn(phone, 'Lem', all, (again) => again())).toBe('locked');
    // Silent is not off, and does not stand in the way: the screen names it.
    cp.machines.delete('mch_2');
    await b.lock.look(all);
    expect(b.lock.view.mayRetire).toBe(true);
    expect(b.lock.view.machines.get('mch_2')?.reached).toBe(false);
    const pins = await b.store.machines('u_1');
    if (one !== undefined) one.unlocked = false;
    expect(await b.lock.turnOn(phone, 'Lem', all, (again) => again())).toBe('done');
    expect((await b.store.machines('u_1')).map((m) => m.machineKey)).toEqual(pins.map((m) => m.machineKey));
    expect((await b.store.ended('u_1')).map((c) => c.lockId)).toEqual([old]);
    // The old lock comes back with the machine that was away, and is not gone over to.
    if (two !== undefined) cp.machines.set('mch_2', two);
    expect(await stop(b.lock.heed('mch_2', 'pass_required'))).toBe('other');
    expect(b.lock.view.machines.get('mch_2')?.stands).toBe('other');
    expect(await b.lock.unlock(lostOne, 'mch_2')).toBe('no-machine');
  });
});

describe('two locks are never made where there is one', () => {
  it('though this browser knows an older one that is over', async () => {
    const { b, cp, m, all, phone } = await locked();
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    const c = new Browser(cp);
    expect(await c.lock.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toBe('done');
    const id = m.chain?.state.lockId;
    b.here();
    expect(await b.lock.look(all)).toBe('locked');
    expect(b.lock.view.machines.get('mch_1')?.stands).toBe('other');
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
    for (const m of machines) m.unlock();
    for (const m of machines.slice(1)) m.unlocked = false;
    const c = new Browser(cp);
    expect(await c.lock.turnOn(new FakeAuthenticator(), 'Lem', listed('mch_2'), go)).toBe('done');
    b.here();
    await b.lock.look(all);
    await vi.waitFor(() => expect(b.lock.view.machines.get('mch_2')?.stands).toBe('other'));
    expect(b.lock.view.mayRetire).toBe(false);
    expect(await b.lock.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toBe('locked');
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
        expect(await other.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toBe('done');
      };
      const k = {
        create: phone.create,
        touch: async (o: PublicKeyCredentialRequestOptions) => {
          if (when === 'during') await first();
          return phone.touch(o);
        },
      };
      const out = await c.lock.turnOn(k, 'Lem', all, (again) => {
        void (when === 'before' ? first() : Promise.resolve()).then(again);
      });
      expect(out).toBe('locked');
      expect(phone.touches).toBe(when === 'before' ? 0 : 1);
      const stands = cp.machines.get('mch_1')?.chain?.state.lockId;
      expect((await c.store.chain('u_1'))?.lockId).toEqual(stands);
      expect(await c.store.ended('u_1')).toEqual([]);
    }
  });

  it('though this browser lost what it knew, and is told "off" under a key nobody vouches for', async () => {
    const { b, cp, m, all, phone } = await locked();
    const lost = b.page({ store: new MemoryLockStore() });
    cp.machines.set('mch_1', await LockedMachine.make('mch_1'));
    expect(await lost.look(all)).toBe('locked');
    expect(await lost.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toBe('locked');
    // The person compares the code of a machine that is off, and goes on.
    m.unlock();
    m.unlocked = false;
    cp.machines.set('mch_1', m);
    expect(await lost.trust('mch_1', await humanFingerprint(m.machineKey))).toBe(true);
    const liar = await LockedMachine.make('mch_1');
    cp.machines.set('mch_1', liar);
    expect(await lost.look(all)).toBe('locked');
    cp.machines.set('mch_1', m);
    expect(await lost.look(all)).toBe('none');
    expect(await lost.turnOn(phone, 'Lem', all, go)).toBe('done');
  });
});

describe('machines that were away', () => {
  // Another browser that knows both machines and is unlocked.
  const joined = async (w: Awaited<ReturnType<typeof locked>>) => {
    const c = new Browser(w.cp);
    await c.lock.look(w.all);
    expect(await c.lock.unlock(w.phone)).toBe('done');
    await vi.waitFor(() => {
      for (const id of ['mch_1', 'mch_2']) expect(c.lock.view.machines.get(id)?.stands).toBe('locked');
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
      await vi.waitFor(() => expect(c.lock.view.machines.get(first)?.stands).toBe(own));
      release();
      await all;
      await vi.waitFor(() => expect(c.lock.view.machines.get('mch_2')?.stands).toBe('locked'));
      await vi.waitFor(() => expect(c.lock.view.machines.get('mch_1')?.stands).toBe('behind'));
    }
  });

  it('do not decide what a Change is made on: the newest there is does', async () => {
    const w = await locked('mch_1', 'mch_2');
    const c = await joined(w);
    w.b.here();
    await away(w, 'mch_1', () => w.b.lock.change({ signOut: true }, w.phone, listed('mch_2')));
    c.here();
    expect(await c.lock.change({ signOut: true }, w.phone, w.all)).toBe('done');
    for (const id of ['mch_1', 'mch_2']) expect(c.lock.view.machines.get(id)?.stands).toBe('locked');
  });

  it('while Lock was turned off are no lock to stop for when it is turned on again', async () => {
    const w = await locked('mch_1', 'mch_2');
    const { b, phone, all } = w;
    await away(w, 'mch_1', async () => {
      expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    });
    expect(await b.lock.look(all)).toBe('none');
    expect(await b.lock.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toBe('done');
    const lockId = (await b.store.chain('u_1'))?.lockId;
    for (const m of w.machines) expect(m.chain?.state.lockId).toEqual(lockId);
  });

  it('while Lock was turned off and on again are taken out of the old lock first', async () => {
    const w = await locked('mch_1', 'mch_2');
    const { b, phone, all } = w;
    await away(w, 'mch_1', async () => {
      expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
      expect(await b.lock.turnOn(new FakeAuthenticator(), 'Lem', listed('mch_2'), go)).toBe('done');
    });
    await b.lock.look(all);
    await vi.waitFor(() => expect(b.lock.view.machines.get('mch_1')?.stands).toBe('behind'));
    expect(b.lock.view.machines.get('mch_1')?.acceptsRemoved).toBe(true);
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

describe('two tabs', () => {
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
    expect(c.page().view.known).toBe(true);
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

  it('on a share is shown nothing, asks no machine and vouches for none', async () => {
    const { lock, at } = pane({ state: 'open' }, true);
    lock.answer('connection', async () => 'shown');
    expect(await at.answer(ask())).toBeUndefined();
    expect(await stop(at.refused('pass_required'))).toBe('refused');
    at.letIn?.();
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
});

describe('a machine with another chain', () => {
  it('that was off when Lock came on is given the whole of it, part by part', async () => {
    const { b, cp, m, phone, all } = await locked();
    for (let i = 0; i < 3; i++) await b.lock.change({ signOut: true }, phone, all);
    const late = await LockedMachine.make('mch_2');
    cp.machines.set('mch_2', late);
    expect(await stop(b.lock.lockMachine('mch_2'))).toBe('key');
    await b.lock.trust('mch_2', await humanFingerprint(late.machineKey));
    await b.lock.lockMachine('mch_2');
    expect(late.state).toBe('on');
    expect(late.chain?.heads.at(-1)).toEqual(m.chain?.heads.at(-1));
  });

  it('that was added with the lock is let in on once it has it', async () => {
    const { b, cp } = await locked();
    const added = await LockedMachine.make('mch_2');
    const now = b.lock.forNew();
    if (now === null) throw new Error('no lock');
    added.waits = { lockId: now.id, head: now.head };
    added.state = 'joining';
    cp.machines.set('mch_2', added);
    const stranger = await LockedMachine.make('mch_2');
    await b.lock.added('mch_2', added.machineKey, 1);
    expect(await stop(b.lock.added('mch_2', stranger.machineKey, 1))).toBe('key');
    expect(await stop(b.lock.heed('mch_2', 'pass_required'))).toBe('none');
    expect(added.state).toBe('on');
    expect(added.endorsement).not.toBeNull();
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
    expect(page.view.machines.get('mch_1')?.stands).toBe('fork');
    expect((await store.chain('u_1'))?.changes).toHaveLength(0);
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
    expect(await b.lock.trust('mch_2', await humanFingerprint(m.machineKey))).toBe(true);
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
    expect(await stop(b.page().delegate(at, pub))).toBe('key');
    cp.machines.delete('mch_1');
    expect(await stop(b.page().delegate(at, pub))).toBe('silent');
  });

  it("of a share gets nothing, and none of the owner's machines passes for one", async () => {
    const { b } = await locked();
    const { pub } = await newTabKey();
    expect(await b.lock.delegate({ ...at, machineId: 'mch_9', guest: true }, pub)).toBeNull();
    expect(await stop(b.lock.delegate({ ...at, guest: true }, pub))).toBe('key');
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
    expect(await stop(tab.check(liar.hostKey))).toBe('key');
    expect((await m.shown((await tab.answer(ask())) ?? ''))?.[0]).toBe(2);
    expect(await stop(tab.answer(ask('trm_2')))).toBe('refused');
    // After a sign-out it has its pin and nothing to show.
    expect(await tabLock(h, null).answer(ask())).toBe('AA');
    expect(await stop(tabLock(h, null).check(liar.hostKey))).toBe('key');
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
    m.unlock();
    await b.lock.look(listed('mch_1'));
    const { pub } = await newTabKey();
    const d = await b.lock.delegate({ machineId: 'mch_1', resource: 'app_1' }, pub);
    if (d === null || d === 'off') throw new Error('no handover');
    expect(readHandover(d.handover)).toMatchObject({ delegation: null, lockKey: null, action: 'app.open' });
  });
});
