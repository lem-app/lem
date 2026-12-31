// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { MachineSummary } from '@/api/types';
import { clearUntrusted } from '@/session/lock-left';
import {
  FakeAuthenticator,
  FakeControlPlane,
  FakeTrust,
  LockedMachine,
  lockPage,
  memoryStorage,
  MemoryLockStore,
} from '@/test-lock';
import { holdStill, quiet } from '@/test-still';
import { hasPass } from './changes';
import { same } from './codec';
import type { LockKeeper } from './core';
import type { KeeperDeps, Passkeys } from './keeper';
import { noteMade } from './made';
import { createdPasskey, decodeSigned } from './passkey';
import { MAX_LIFE } from './state';
import { passIn, SHORT_LIFE, type Pass } from './statements';
import { flagOf, forgetPasses, keepAnswer, type KeptChain, type Me } from './store';
import { noteClear, noteTrust, oweUntrust, trustNow, untrustHeard, type BrowserTrust } from './trust';

const START = 1_800_000_000;
const BACK = 300;
const ALL = [{ machine_id: 'mch_1', online: true, status: 'active' }] as unknown as MachineSummary[];

let now = START;
const clock = () => now;
let m: LockedMachine;
let cp: FakeControlPlane;
let phone: FakeAuthenticator;
let store: MemoryLockStore;

// Each answer is asked for a moment after the one before.
let asked = 0;
const trusted = (session: string): BrowserTrust => ({ is: 'trusted', session, asked: ++asked });
const short = (session: string, endsAt = now + SHORT_LIFE): BrowserTrust => ({
  is: 'short',
  session,
  asked: ++asked,
  endsAt,
});
holdStill();

beforeEach(async () => {
  now = START;
  vi.stubGlobal('localStorage', memoryStorage());
  vi.stubGlobal('navigator', {});
  m = await LockedMachine.make('mch_1');
  cp = new FakeControlPlane([m], clock);
  phone = new FakeAuthenticator();
  await lockPage(cp, { store: new MemoryLockStore(), clock }).turnOn(phone, 'Lem', ALL, (again) => again());
  vi.stubGlobal('localStorage', memoryStorage());
  store = new MemoryLockStore();
});

const page = (trust: FakeTrust, o: Partial<KeeperDeps> = {}) =>
  lockPage(cp, { store, clock, trust, makesHere: async () => true, ...o });

/** A page load, as App does it. */
async function visit(t: BrowserTrust, o: Partial<KeeperDeps> = {}) {
  await clearUntrusted(t.session, store);
  const trust = new FakeTrust(t);
  const lock = page(trust, o);
  await quiet();
  return { lock, trust };
}

async function unlocked(t: BrowserTrust, o: Partial<KeeperDeps> = {}) {
  const v = await visit(t, o);
  await v.lock.look(ALL);
  expect(await v.lock.unlock(phone)).toBe('done');
  await quiet();
  return v;
}

const passOf = (signed: Uint8Array): Pass => passIn(decodeSigned(signed).statement);
const kept = async (): Promise<Pass | null> => {
  const me = await store.me('u_1');
  return me && passOf(me.pass);
};
const shows = async (lock: LockKeeper) =>
  (await lock.operation('mch_1', { requestHash: new Uint8Array(32), key: 'k', notAfter: 1 })) !== 'AA';

async function newOne(lock: LockKeeper) {
  return createdPasskey(await new FakeAuthenticator().create(lock.newPasskey('Lem')), now);
}

describe('how long an unlock lasts', () => {
  it('in a browser the person trusts, 30 days', async () => {
    const { lock } = await unlocked(trusted('sd_1'));
    expect(lock.view.until).toBe(START - BACK + MAX_LIFE);
  });

  it('in any other, 12 hours at most', async () => {
    const { lock } = await unlocked(short('sd_1', START + 10 * SHORT_LIFE));
    expect(lock.view.until).toBe(START - BACK + SHORT_LIFE);
  });

  it('and never longer than the sign-in', async () => {
    const { lock } = await unlocked(short('sd_1', START + 3600));
    expect(lock.view.until).toBe(START + 3600);
    expect(await shows(lock)).toBe(true);
    now = START + 3600;
    expect(await shows(lock)).toBe(false);
  });

  it('opens nothing once the sign-in is to end before it', async () => {
    const { lock, trust } = await unlocked(short('sd_1'));
    expect(await shows(lock)).toBe(true);
    trust.say(short('sd_1', START + 3600));
    expect(await shows(lock)).toBe(false);
  });

  it('is asked for again, and is no longer the second time', async () => {
    const { lock } = await unlocked(short('sd_1', START + SHORT_LIFE));
    now += 3600;
    await lock.unlock(phone);
    expect((await kept())?.notAfter).toBeLessThanOrEqual(START + SHORT_LIFE);
  });

  it('is short too where Lock is turned on here', async () => {
    const fresh = await LockedMachine.make('mch_1');
    cp = new FakeControlPlane([fresh], clock);
    const { lock } = await visit(short('sd_1'));
    await lock.turnOn(new FakeAuthenticator(), 'Lem', ALL, (again) => again());
    expect(lock.view.until).toBe(START - BACK + SHORT_LIFE);
    expect((await kept())?.notAfter).toBe(START - BACK + SHORT_LIFE);
  });

  it.each([
    ['a passkey added', async (lock: LockKeeper) => ({ add: await newOne(lock), name: 'Phone' })],
    ['the others signed out', () => ({ signOut: true }) as const],
  ])('is short too with %s', async (_, change) => {
    const { lock } = await unlocked(short('sd_1'));
    now += 60;
    expect(await lock.change(await change(lock), phone, ALL)).toBe('done');
    const signed = m.chain?.changes.at(-1) ?? new Uint8Array();
    const end = now - BACK + SHORT_LIFE;
    expect(passOf(signed).notAfter).toBe(end);
    expect((await kept())?.notAfter).toBe(end);
    expect(lock.view.state).toBe('open');
  });

  it('is fixed before the touch', async () => {
    const { lock, trust } = await visit(short('sd_1'));
    await lock.look(ALL);
    const touch: Passkeys['touch'] = (o) => {
      trust.say(trusted('sd_1'));
      return phone.touch(o);
    };
    expect(await lock.unlock({ touch })).toBe('done');
    expect(lock.view.until).toBe(START - BACK + SHORT_LIFE);
  });

  it('a long one signed while the person took their trust back is never kept', async () => {
    const { lock, trust } = await visit(trusted('sd_1'));
    await lock.look(ALL);
    const touch: Passkeys['touch'] = (o) => {
      trust.say(short('sd_1'));
      return phone.touch(o);
    };
    expect(await lock.unlock({ touch })).toBe('needs-unlock');
    expect(await kept()).toBeNull();
    expect(await shows(lock)).toBe(false);
  });

  it('is short in a page that has yet to hear that the person does not trust the browser', async () => {
    const { lock } = await visit(trusted('sd_1'));
    const other = await visit(trusted('sd_1'));
    await lock.look(ALL);
    other.trust.say(short('sd_1'));
    await lock.unlock(phone);
    expect((await kept())?.notAfter).toBe(START - BACK + SHORT_LIFE);
  });
});

describe('an unlock in a browser the person does not trust', () => {
  it.each([
    { is: 'short', next: () => short('sd_2', START + SHORT_LIFE) },
    { is: 'trusted', next: () => trusted('sd_2') },
  ])('opens nothing under another sign-in of the same account: $is', async ({ next }) => {
    const { lock } = await unlocked(short('sd_1'));
    expect(await shows(lock)).toBe(true);
    lock.close();
    // Nothing was cleared, and nothing can be deleted.
    store.dropMe = () => Promise.reject(new Error('disk'));
    const again = page(new FakeTrust(next()));
    await quiet();
    expect(await store.me('u_1')).not.toBeNull();
    expect(await shows(again)).toBe(false);
    expect(again.view.state).toBe('locked');
  });

  it('is deleted under another sign-in, even where nothing was cleared', async () => {
    (await unlocked(short('sd_1'))).lock.close();
    page(new FakeTrust(trusted('sd_2')));
    await vi.waitFor(async () => expect(await store.me('u_1')).toBeNull());
  });

  it('is still there after a reload', async () => {
    (await unlocked(short('sd_1'))).lock.close();
    const { lock } = await visit(short('sd_1'));
    expect(await shows(lock)).toBe(true);
  });

  it('stays as short as it is once the person trusts the browser, and the next is long', async () => {
    const { lock, trust } = await unlocked(short('sd_1'));
    trust.say(trusted('sd_1'));
    await quiet();
    expect(lock.view.until).toBe(START - BACK + SHORT_LIFE);
    await lock.unlock(phone);
    expect(lock.view.until).toBe(START - BACK + MAX_LIFE);
    lock.close();
    expect(await shows((await visit(trusted('sd_2'))).lock)).toBe(true);
  });
});

describe('an unlock of 30 days', () => {
  it('goes on under the next sign-in, where the person trusts the browser again', async () => {
    (await unlocked(trusted('sd_1'))).lock.close();
    expect(await shows((await visit(trusted('sd_2'))).lock)).toBe(true);
  });

  it('is deleted where they do not', async () => {
    (await unlocked(trusted('sd_1'))).lock.close();
    expect(await shows((await visit(short('sd_2'))).lock)).toBe(false);
    expect(await store.me('u_1')).toBeNull();
  });

  it('is deleted by the next page, where the person stopped trusting the browser with none open', async () => {
    (await unlocked(trusted('sd_1'))).lock.close();
    const { lock } = await visit(short('sd_1'));
    expect(await shows(lock)).toBe(false);
    expect(await store.me('u_1')).toBeNull();
  });

  it('from before a pass named its sign-in opens nothing where they do not, though it ends before that does', async () => {
    (await unlocked(trusted('sd_1'))).lock.close();
    const old = (await store.me('u_1')) as Me;
    delete old.session;
    await store.keepMe('u_1', old, (await store.chain('u_1')) as KeptChain);
    now += MAX_LIFE - 3600;
    expect(await shows((await visit(trusted('sd_1'))).lock)).toBe(true);
    expect(await shows((await visit(short('sd_1'))).lock)).toBe(false);
    expect(await store.me('u_1')).toBeNull();
  });

  it('is over at once, and deleted, when the person stops trusting the browser', async () => {
    const untrusted = vi.fn(async () => true);
    const { lock, trust } = await unlocked(trusted('sd_1'), { untrusted });
    expect(await shows(lock)).toBe(true);
    trust.say(short('sd_1'));
    expect(lock.view).toMatchObject({ state: 'locked', until: null, trusted: false });
    expect(await shows(lock)).toBe(false);
    await quiet();
    expect(await store.me('u_1')).toBeNull();
    expect(untrusted.mock.calls).toEqual([['mch_1']]);
    trust.say(trusted('sd_1'));
    await quiet();
    expect(await shows(lock)).toBe(false);
  });

  it('takes the machines’ secrets with it once, in a page opened after the trust ended too', async () => {
    await unlocked(trusted('sd_1'));
    const untrusted = vi.fn(async () => true);
    const { trust } = await visit(short('sd_1'), { untrusted });
    expect(untrusted.mock.calls).toEqual([['mch_1']]);
    trust.say(short('sd_1'));
    await quiet();
    await visit(short('sd_1'), { untrusted });
    expect(untrusted, 'those of this sign-in stay').toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the page ended before they were gone from the disk', () => new Promise<boolean>(() => {})],
    ['they could not be deleted', async () => false],
  ])('takes the machines’ secrets with it in the next page where %s', async (_, untrusted) => {
    const { trust } = await unlocked(trusted('sd_1'), { untrusted });
    trust.say(short('sd_1'));
    await quiet();
    const next = vi.fn(async () => true);
    await visit(short('sd_1'), { untrusted: next });
    expect(next.mock.calls).toEqual([['mch_1']]);
  });

  it('takes the secrets of every machine, and all of them again where one could not be deleted', async () => {
    const { lock, trust } = await unlocked(trusted('sd_1'), { untrusted: async (id) => id !== 'mch_2' });
    cp.machines.set('mch_2', await LockedMachine.make('mch_2'));
    await lock.lockMachine('mch_2');
    trust.say(short('sd_1'));
    await quiet();
    const next = vi.fn(async () => true);
    await visit(short('sd_1'), { untrusted: next });
    expect(next.mock.calls).toEqual([['mch_1'], ['mch_2']]);
  });

  it('takes them again in the next sign-in that is not trusted, though they were gone in the one before', () => {
    noteTrust('u_1', short('sd_1'));
    noteClear('u_1');
    expect(noteTrust('u_1', short('sd_1'))).toBe(false);
    expect(noteTrust('u_1', short('sd_2'))).toBe(true);
  });

  it('takes them once more in a page that was told of a trust in between', async () => {
    const untrusted = vi.fn(async () => true);
    await unlocked(trusted('sd_1'));
    const { trust } = await visit(short('sd_1'), { untrusted });
    trust.say(trusted('sd_1'));
    await quiet();
    trust.say(short('sd_1'));
    await quiet();
    expect(untrusted.mock.calls).toEqual([['mch_1'], ['mch_1']]);
  });

  it('starts Lock at no machine once the trust it came with is over, though a short one took its place on the way', async () => {
    const { lock, trust } = await unlocked(trusted('sd_1'));
    const added = await LockedMachine.make('mch_2');
    cp.machines.set('mch_2', added);
    const take = added.take.bind(added);
    added.take = async (t) => {
      added.take = take;
      trust.say(short('sd_1'));
      await quiet();
      expect(await lock.unlock(phone)).toBe('done');
      return take(t);
    };
    await expect(lock.lockMachine('mch_2')).rejects.toMatchObject({ what: 'refused' });
    expect(lock.view.state).toBe('open');
    expect(added.state).toBe('off');
    await lock.lockMachine('mch_2');
    expect(added.state).toBe('on');
  });
});

describe('an unlock of 30 days in a page that no one told', () => {
  it('opens nothing from the moment another tab stopped trusting the browser', async () => {
    const { lock } = await unlocked(trusted('sd_1'));
    const other = await visit(trusted('sd_1'));
    expect(await shows(lock)).toBe(true);
    // The other tab could not delete it either.
    store.dropMe = () => Promise.reject(new Error('disk'));
    other.trust.say(short('sd_1'));
    expect(await shows(lock)).toBe(false);
    await expect(
      lock.delegate({ machineId: 'mch_1', resource: 'trm_1' }, new Uint8Array(65).fill(4)),
    ).rejects.toMatchObject({ what: 'unlock' });
  });

  it('goes by its own sign-in, and by the end that the other tab noted', () => {
    noteTrust('u_1', short('sd_1', START + 60));
    const told = trusted('sd_2');
    expect(trustNow('u_1', told)).toEqual({ ...short('sd_2', START + 60), asked: told.asked });
  });

  it('is deleted by then, and the page asks for the passkey', async () => {
    const { lock } = await unlocked(trusted('sd_1'));
    const other = await visit(trusted('sd_1'));
    other.trust.say(short('sd_1'));
    await vi.waitFor(async () => expect(await store.me('u_1')).toBeNull());
    store.wrote();
    await vi.waitFor(() => expect(lock.view.state).toBe('locked'));
    await lock.unlock(phone);
    expect(lock.view.until).toBe(START - BACK + SHORT_LIFE);
  });

  it('may keep nothing more of them from that moment, until it has dropped what it holds', async () => {
    const { lock } = await unlocked(trusted('sd_1'));
    const other = await visit(trusted('sd_1'));
    expect(lock.holdsUntrusted).toBe(false);
    other.trust.say(short('sd_1'));
    expect(lock.holdsUntrusted).toBe(true);
    await quiet();
    store.wrote();
    await quiet();
    expect(lock.holdsUntrusted).toBe(false);
  });

  it('comes up as not trusted, and leaves it noted, where its own answer is from before', async () => {
    (await unlocked(trusted('sd_1'))).lock.close();
    const other = await visit(trusted('sd_1'));
    const before = trusted('sd_1');
    other.trust.say(short('sd_1'));
    await quiet();
    const untrusted = vi.fn(async () => true);
    const { lock, trust } = await visit(before, { untrusted });
    expect(lock.view).toMatchObject({ state: 'locked', trusted: false });
    expect(untrusted.mock.calls).toEqual([['mch_1']]);
    expect(trustNow('u_1', trusted('sd_1')).is).toBe('short');
    trust.say(trusted('sd_1'));
    expect(lock.view.trusted).toBe(true);
    expect(trustNow('u_1', trusted('sd_1')).is).toBe('trusted');
  });

  it('leaves it noted on an answer from before, once the secrets are gone too', () => {
    const before = trusted('sd_1');
    noteTrust('u_1', short('sd_1'));
    noteClear('u_1');
    noteTrust('u_1', before);
    expect(trustNow('u_1', before).is).toBe('short');
  });

  it('is trusted again by any answer, where the note does not say when it was asked for', () => {
    localStorage.setItem('lem.lock-short.v1:u_1', `sd_1 ${START + SHORT_LIFE}`);
    const again = trusted('sd_1');
    noteTrust('u_1', again);
    expect(trustNow('u_1', again).is).toBe('trusted');
  });

  it('may keep names where no lock is known, which are not under one', async () => {
    const { lock } = await visit(short('sd_1'));
    expect(lock.holdsUntrusted).toBe(false);
  });

  it('takes them as the page comes back from the back/forward cache, where it heard nothing', async () => {
    const win = new EventTarget();
    vi.stubGlobal('window', win);
    onTestFinished(() => void vi.stubGlobal('window', undefined));
    const untrusted = vi.fn(async () => true);
    await unlocked(trusted('sd_1'), { untrusted });
    noteTrust('u_1', short('sd_1'));
    const shown = (persisted: boolean) =>
      win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }));
    shown(false);
    await quiet();
    expect(untrusted).not.toHaveBeenCalled();
    shown(true);
    await quiet();
    expect(untrusted.mock.calls).toEqual([['mch_1']]);
  });

  it('takes the machines’ secrets out of that page too, and leaves it those of the short one', async () => {
    const untrusted = vi.fn(async () => true);
    const { lock, trust } = await unlocked(trusted('sd_1'), { untrusted });
    const other = await visit(trusted('sd_1'), { untrusted: async () => true });
    other.trust.say(short('sd_1'));
    await quiet();
    store.wrote();
    await quiet();
    expect(untrusted.mock.calls).toEqual([['mch_1']]);
    await lock.unlock(phone);
    trust.say(short('sd_1'));
    await quiet();
    expect(untrusted).toHaveBeenCalledTimes(1);
  });

  it('a short one is over too when they say so again, in each tab and with the secrets, and never open between', async () => {
    const untrusted = vi.fn(async () => true);
    const { lock, trust } = await unlocked(trusted('sd_1'), { untrusted });
    trust.say(short('sd_1'));
    await quiet();
    await lock.unlock(phone);
    const other = await visit(short('sd_1'));
    expect(await shows(other.lock)).toBe(true);
    untrusted.mockClear();
    const states: string[] = [];
    lock.subscribe(() => states.push(lock.view.state));
    lock.endPass();
    trust.say(short('sd_1', START + SHORT_LIFE + 1));
    expect(await shows(lock)).toBe(false);
    await quiet();
    expect(new Set(states)).toEqual(new Set(['locked']));
    expect(await store.me('u_1')).toBeNull();
    expect(untrusted.mock.calls).toEqual([['mch_1']]);
    store.wrote();
    await quiet();
    expect(other.lock.view.state).toBe('locked');
    expect(await lock.unlock(phone)).toBe('done');
    expect(await shows(lock)).toBe(true);
  });

  it('a press ends it by itself, and takes the secrets, whoever else hears of the press', async () => {
    const untrusted = vi.fn(async () => true);
    const { lock, trust } = await unlocked(trusted('sd_1'), { untrusted });
    trust.say(short('sd_1'));
    await quiet();
    await lock.unlock(phone);
    untrusted.mockClear();
    lock.endPass();
    expect(lock.view.state).toBe('locked');
    await quiet();
    expect(untrusted.mock.calls).toEqual([['mch_1']]);
  });

  it('a press in a page from before a sign-out leaves the pass of the sign-in since', async () => {
    const { lock } = await unlocked(trusted('sd_1'));
    localStorage.setItem('lem.lock-outs.v1', '1');
    await unlocked(trusted('sd_2'));
    const since = await store.me('u_1');
    expect(since?.outs).toBe('1');
    lock.endPass();
    await quiet();
    expect(await store.me('u_1')).toEqual(since);
  });

  it('a press the control plane has not taken stands against its answers, in that sign-in alone', () => {
    noteTrust('u_1', short('sd_1'));
    oweUntrust('sd_1');
    noteTrust('u_1', { ...trusted('sd_1'), asked: 9e15 });
    expect(trustNow('u_1', trusted('sd_1')).is).toBe('short');
    untrustHeard('sd_1');
    noteTrust('u_1', { ...trusted('sd_1'), asked: 9e15 });
    expect(trustNow('u_1', trusted('sd_1')).is).toBe('trusted');
    noteTrust('u_1', short('sd_1'));
    oweUntrust('sd_1');
    noteTrust('u_1', { ...trusted('sd_2'), asked: 9e15 });
    expect(trustNow('u_1', trusted('sd_2')).is).toBe('trusted');
  });

  it('nor does a short one, once the browser has another sign-in', async () => {
    const { lock, trust } = await unlocked(short('sd_1'));
    trust.say(trusted('sd_2'));
    expect(await shows(lock)).toBe(false);
  });
});

/** Whoever copies the browser's files has the key and every pass in the history. */
const longForTheKey = async (): Promise<Pass[]> => {
  const me = await store.me('u_1');
  const chain = await store.chain('u_1');
  if (me === null || chain === null) throw new Error('not unlocked');
  const waiting = await store.pending('u_1');
  const changes = [...chain.changes, ...(waiting === null ? [] : [waiting])];
  return [chain.first, ...changes.filter(hasPass)]
    .map(passOf)
    .filter((p) => same(p.browserKey, me.browserKey) && p.notAfter > now + SHORT_LIFE);
};

const notYetLocked = async () => {
  cp = new FakeControlPlane([await LockedMachine.make('mch_1')], clock);
};
const turnOn = (lock: LockKeeper, k: Passkeys = phone) => lock.turnOn(k, 'Lem', ALL, (again) => again());

/** The person takes their trust back in another tab with the passkey's dialog still open. */
const stoppedDuring = (trust: FakeTrust): Passkeys => ({
  create: phone.create,
  touch: async (o) => {
    const signed = await phone.touch(o);
    trust.say(short('sd_1'));
    await quiet();
    return signed;
  },
});

describe('the key of a pass of 30 days, once the browser is no longer trusted', () => {
  const unlockedAgain = async (lock: LockKeeper) => {
    await quiet();
    expect(await store.me('u_1')).toBeNull();
    expect(await lock.unlock(phone)).toBe('done');
    await quiet();
    expect(await longForTheKey()).toEqual([]);
  };

  it('is not the next unlock’s, where Lock was turned on with it', async () => {
    await notYetLocked();
    const { lock, trust } = await visit(trusted('sd_1'));
    await turnOn(lock);
    expect(await longForTheKey()).toHaveLength(1);
    trust.say(short('sd_1'));
    await unlockedAgain(lock);
  });

  it('nor where a Change was signed with it', async () => {
    const { lock, trust } = await unlocked(trusted('sd_1'));
    expect(await lock.change({ signOut: true }, phone, ALL)).toBe('done');
    expect(await longForTheKey()).toHaveLength(1);
    trust.say(short('sd_1'));
    await unlockedAgain(lock);
  });

  it('nor where the trust went while Lock was being turned on', async () => {
    await notYetLocked();
    const { lock, trust } = await visit(trusted('sd_1'));
    await turnOn(lock, stoppedDuring(trust));
    await unlockedAgain(lock);
  });

  it('nor where it went during a Change that is still on its way', async () => {
    const { lock, trust } = await unlocked(trusted('sd_1'));
    trust.say(short('sd_1'));
    await quiet();
    trust.say(trusted('sd_1'));
    cp.drop = (q) => q.request.length > 92;
    await lock.change({ signOut: true }, stoppedDuring(trust), ALL);
    expect(lock.view.pending).toBe('signOut');
    await unlockedAgain(lock);
  });

  it('nor where another tab unlocked during that Change', async () => {
    const { lock, trust } = await unlocked(trusted('sd_1'));
    trust.say(short('sd_1'));
    await quiet();
    trust.say(trusted('sd_1'));
    const other = await visit(trusted('sd_1'));
    await other.lock.look(ALL);
    const touch: Passkeys['touch'] = async (o) => {
      expect(await other.lock.unlock(phone)).toBe('done');
      store.wrote();
      await quiet();
      return phone.touch(o);
    };
    expect(await lock.change({ signOut: true }, { touch }, ALL)).toBe('done');
    trust.say(short('sd_1'));
    await unlockedAgain(lock);
  });

  it('nor in a page that has not yet dropped it', async () => {
    const { lock } = await unlocked(trusted('sd_1'));
    expect(await lock.change({ signOut: true }, phone, ALL)).toBe('done');
    const other = await visit(trusted('sd_1'));
    other.trust.say(short('sd_1'));
    await vi.waitFor(async () => expect(await store.me('u_1')).toBeNull());
    await unlockedAgain(lock);
  });
});

describe('a Change still on its way', () => {
  const underWay = async () => {
    const v = await unlocked(trusted('sd_1'));
    cp.drop = (q) => q.request.length > 92;
    await v.lock.change({ signOut: true }, phone, ALL);
    expect(v.lock.view.pending).toBe('signOut');
    v.trust.say(short('sd_1'));
    await quiet();
    return v;
  };
  const leavesThePass = async (lock: LockKeeper) => {
    await lock.unlock(phone);
    const mine = await kept();
    expect(mine).not.toBeNull();
    cp.drop = () => false;
    await lock.taken('mch_1');
    expect(lock.view.pending).toBeNull();
    expect(await kept()).toEqual(mine);
    expect(await shows(lock)).toBe(false);
  };

  it('brings no pass of 30 days to a browser no longer trusted', async () => {
    await leavesThePass((await underWay()).lock);
  });

  it('brings none either to a page that no one told, though what it has could not be deleted', async () => {
    const { lock } = await unlocked(trusted('sd_1'));
    now += 60;
    cp.drop = (q) => q.request.length > 92;
    await lock.change({ signOut: true }, phone, ALL);
    const other = await visit(trusted('sd_1'));
    const before = await kept();
    store.dropMe = () => Promise.reject(new Error('disk'));
    other.trust.say(short('sd_1'));
    cp.drop = () => false;
    await lock.taken('mch_1');
    expect(lock.view.pending).toBeNull();
    expect(await kept()).toEqual(before);
    expect(await shows(lock)).toBe(false);
  });

  it('nor one under a key it has no more, where it is trusted again', async () => {
    const { lock, trust } = await underWay();
    trust.say(trusted('sd_1'));
    await leavesThePass(lock);
  });
});

describe('a pass that is kept', () => {
  const meanwhile = (during: () => unknown): Passkeys => ({
    create: phone.create,
    touch: async (o) => {
      const signed = await phone.touch(o);
      await during();
      await quiet();
      return signed;
    },
  });

  it.each(['an unlock', 'the first here', 'turning Lock on'])(
    'is never bound to the sign-in that began during the touch: %s',
    async (what) => {
      if (what === 'turning Lock on') await notYetLocked();
      const { lock, trust } = await visit(short('sd_1'));
      await lock.look(ALL);
      if (what === 'an unlock') expect(await lock.unlock(phone)).toBe('done');
      const k = meanwhile(() => trust.say(short('sd_2')));
      await (what === 'turning Lock on' ? turnOn(lock, k) : lock.unlock(k));
      expect(await store.me('u_1')).toBeNull();
      expect(await shows(lock)).toBe(false);
    },
  );

  it('is bound to its sign-in where the person trusted the browser during a Change', async () => {
    const { lock, trust } = await unlocked(short('sd_1'));
    const k = meanwhile(() => trust.say(trusted('sd_1')));
    expect(await lock.change({ signOut: true }, k, ALL)).toBe('done');
    expect((await kept())?.notAfter).toBe(START - BACK + SHORT_LIFE);
    expect(await shows(lock)).toBe(true);
    lock.close();
    expect(await shows((await visit(trusted('sd_2'))).lock)).toBe(false);
  });

  it('comes with a Change into the sign-in in which that is kept, where there was none', async () => {
    const { lock, trust } = await unlocked(short('sd_1'));
    await store.forgetMe();
    store.wrote();
    await quiet();
    // Before a machine takes it, which binds it anew.
    cp.drop = (q) => q.request.length > 92;
    const k = meanwhile(() => trust.say(short('sd_2')));
    expect(await lock.change({ signOut: true }, k, ALL)).toBe('done');
    expect((await store.me('u_1'))?.session).toBe('sd_2');
  });

  it('since a sign-out stays, whatever a page from before it reads', async () => {
    const { lock } = await unlocked(trusted('sd_1'));
    await forgetPasses(store);
    const next = await unlocked(trusted('sd_1'));
    const mine = await kept();
    expect(mine).not.toBeNull();
    store.wrote();
    await quiet();
    expect(await shows(lock)).toBe(false);
    expect(await kept()).toEqual(mine);
    expect(await shows(next.lock)).toBe(true);
  });

  it('comes with a Change, where the one before it ended with the trust and could not be deleted', async () => {
    const { lock, trust } = await unlocked(trusted('sd_1'));
    store.dropMe = () => Promise.reject(new Error('disk'));
    trust.say(short('sd_1'));
    await quiet();
    const [mine, notes] = [store, localStorage];
    store = new MemoryLockStore();
    vi.stubGlobal('localStorage', memoryStorage());
    const elsewhere = await unlocked(trusted('sd_9'));
    const add = await newOne(elsewhere.lock);
    expect(await elsewhere.lock.change({ add, name: '' }, phone, ALL)).toBe('done');
    elsewhere.lock.close();
    store = mine;
    vi.stubGlobal('localStorage', notes);
    await lock.look(ALL);
    expect(lock.view.state).toBe('locked');
    expect(await lock.change({ signOut: true }, phone, ALL)).toBe('done');
    expect(lock.view).toMatchObject({ state: 'open', until: START - BACK + SHORT_LIFE });
  });

  it('is there while its Change is on its way, where there was none', async () => {
    const { lock } = await visit(short('sd_1'));
    await lock.look(ALL);
    await lock.unlock(phone);
    await store.forgetMe();
    store.wrote();
    await quiet();
    cp.drop = (q) => q.request.length > 92;
    expect(await lock.change({ signOut: true }, phone, ALL)).toBe('done');
    expect(lock.view.pending).toBe('signOut');
    expect((await kept())?.notAfter).toBe(START - BACK + SHORT_LIFE);
  });

  it('that came with a Change is tried once, where another tab has the history further', async () => {
    const { lock } = await unlocked(trusted('sd_1'));
    const add = await newOne(lock);
    await store.forgetMe();
    store.wrote();
    await quiet();
    cp.drop = (q) => q.request.length > 92;
    const keepMe = vi.spyOn(store, 'keepMe').mockResolvedValue(false);
    expect(await lock.change({ add, name: '' }, phone, ALL)).toBe('done');
    expect(keepMe).toHaveBeenCalledTimes(1);
  });

  it('is asked for no more once the sign-in is over', async () => {
    const { lock } = await visit(short('sd_1', START));
    await lock.look(ALL);
    const touch = vi.fn(phone.touch);
    await expect(lock.unlock({ touch })).rejects.toMatchObject({ what: 'clock' });
    expect(touch).not.toHaveBeenCalled();
  });

  it('is not written once the person signed out while it was checked', async () => {
    // The last look at the clock before a pass is written is for the check.
    const unlocks = async (signOutAt: number) => {
      let [looks, isSigned, isWritten] = [0, false, false];
      const { keepMe } = store;
      const { lock } = await visit(trusted('sd_1'), {
        now: () => {
          if (isSigned && !isWritten && looks++ === signOutAt) queueMicrotask(() => void forgetPasses(store));
          return now * 1000;
        },
      });
      await lock.look(ALL);
      store.keepMe = (...a) => {
        isWritten = true;
        return keepMe(...a);
      };
      const k = meanwhile(() => (isSigned = true));
      const outcome = await lock.unlock(k).catch((e: unknown) => e);
      lock.close();
      store.keepMe = keepMe;
      return { looks, isWritten, outcome };
    };
    const { looks, outcome } = await unlocks(Infinity);
    expect(outcome).toBe('done');
    await store.forgetMe();
    expect(await unlocks(looks - 1)).toMatchObject({ isWritten: false, outcome: { what: 'storage' } });
    expect(await store.me('u_1')).toBeNull();
  });

  it('is not written after a sign-out, however close the two are', async () => {
    // signOutAt: after which look at the trust, of those from the touch until the pass is written.
    const unlocks = async (signOutAt: number) => {
      const { lock, trust } = await visit(trusted('sd_1'));
      const { now: told } = trust;
      const { keepMe } = store;
      let [looks, isSigned, isOut, wrote] = [0, false, false, null as 'before' | 'after' | null];
      trust.now = () => {
        if (isSigned && wrote === null && looks++ === signOutAt)
          queueMicrotask(() => {
            isOut = true;
            void forgetPasses(store);
          });
        return told();
      };
      store.keepMe = (...a) => {
        wrote = isOut ? 'after' : 'before';
        return keepMe(...a);
      };
      await lock.look(ALL);
      await lock.unlock(meanwhile(() => (isSigned = true))).catch(() => {});
      await quiet();
      lock.close();
      store.keepMe = keepMe;
      return { looks, wrote };
    };
    const { looks, wrote } = await unlocks(Infinity);
    expect(wrote).toBe('before');
    for (let i = 0; i < looks; i++) expect((await unlocks(i)).wrote).not.toBe('after');
  });

  it('does not come with a Change that a machine took where it could not be checked, and the Change stands', async () => {
    // breaksAt: which signature, of those looked at from the handing on until the history is kept.
    const settled = async (breaksAt: number) => {
      const { lock } = await unlocked(trusted('sd_1'));
      const { keepChain } = store;
      let [looks, isHanded, brings] = [0, false, null as boolean | null];
      const { prototype } = SubtleCrypto;
      const { verify } = prototype;
      const spy = vi.spyOn(prototype, 'verify').mockImplementation(function (this: SubtleCrypto, ...a) {
        if (isHanded && brings === null && looks++ === breaksAt)
          return Promise.reject(new Error('no crypto'));
        return verify.apply(this, a);
      });
      store.keepChain = (c, me) => {
        brings ??= me !== undefined;
        return keepChain(c, me);
      };
      cp.relay = (r, q) => {
        isHanded ||= q.request.length > 92;
        return [r];
      };
      const outcome = await lock.change({ signOut: true }, phone, ALL);
      await quiet();
      spy.mockRestore();
      store.keepChain = keepChain;
      const { pending, state } = lock.view;
      lock.close();
      return { looks, brings, outcome, pending, state };
    };
    const { looks, ...whole } = await settled(Infinity);
    expect(whole).toEqual({ brings: true, outcome: 'done', pending: null, state: 'open' });
    // The last is the pass itself.
    expect(await settled(looks - 1)).toMatchObject({ ...whole, brings: false, state: expect.any(String) });
  });

  it('comes from no page that was closed while it was checked', async () => {
    // closeAt: which look at the trust, of those from the handing on until the history is kept, closes the page.
    const settled = async (closeAt: number) => {
      const { lock, trust } = await unlocked(trusted('sd_1'));
      const { now: told } = trust;
      const { keepChain } = store;
      let [looks, isHanded, brings] = [0, false, null as boolean | null];
      trust.now = () => {
        if (isHanded && brings === null && looks++ === closeAt) queueMicrotask(() => lock.close());
        return told();
      };
      store.keepChain = (c, me) => {
        brings ??= me !== undefined;
        return keepChain(c, me);
      };
      cp.relay = (r, q) => {
        isHanded ||= q.request.length > 92;
        return [r];
      };
      await lock.change({ signOut: true }, phone, ALL).catch(() => {});
      await quiet();
      store.keepChain = keepChain;
      lock.close();
      return { looks, brings };
    };
    const { looks, brings } = await settled(Infinity);
    expect(brings).toBe(true);
    // The last is the question itself, and the one before it is as the pass is made ready.
    expect((await settled(looks - 2)).brings).toBe(false);
  });
});

describe('a passkey on this device', () => {
  beforeEach(() => {
    phone.attachment = 'cross-platform';
  });

  it('is offered in a browser the person trusts', async () => {
    expect((await unlocked(trusted('sd_1'))).lock.view.offer).toBe('here');
  });

  it('is not offered in any other until they do', async () => {
    const { lock, trust } = await unlocked(short('sd_1'));
    expect(lock.view.offer).toBeNull();
    trust.say(trusted('sd_1'));
    expect(lock.view.offer).toBe('here');
  });

  it('nor in a page that no one told that the person took their trust back', async () => {
    const { lock, trust } = await unlocked(short('sd_1'));
    trust.say(trusted('sd_1'));
    await quiet();
    expect(lock.view.offer).toBe('here');
    const other = await visit(trusted('sd_1'));
    other.trust.say(short('sd_1'));
    await lock.look(ALL);
    await quiet();
    expect(lock.view).toMatchObject({ state: 'open', offer: null });
  });

  it('nor is a second one', async () => {
    const one = new FakeAuthenticator();
    one.syncable = false;
    cp = new FakeControlPlane([await LockedMachine.make('mch_1')], clock);
    const { lock, trust } = await visit(short('sd_1'));
    await lock.turnOn(one, 'Lem', ALL, (again) => again());
    expect(lock.view.offer).toBeNull();
    trust.say(trusted('sd_1'));
    expect(lock.view.offer).toBe('second');
  });

  it.each([
    [short('sd_1'), 'cross-platform'],
    [trusted('sd_1'), undefined],
  ])('is not what turning Lock on asks for there: $is', async (t, attachment) => {
    await notYetLocked();
    const { lock } = await visit(t);
    const create = vi.fn(phone.create);
    await turnOn(lock, { create, touch: phone.touch });
    expect(create.mock.calls[0]?.[0].authenticatorSelection?.authenticatorAttachment).toBe(attachment);
  });

  it('is not what Add passkey asks for there', async () => {
    const { lock, trust } = await unlocked(short('sd_1'));
    const where = (here: boolean) =>
      lock.newPasskey('Lem', here).authenticatorSelection?.authenticatorAttachment;
    expect([where(false), where(true)]).toEqual(['cross-platform', 'cross-platform']);
    trust.say(trusted('sd_1'));
    expect([where(false), where(true)]).toEqual([undefined, 'platform']);
  });
});

describe('what is left in a browser the person does not trust', () => {
  const everything = async () => ({
    chain: await store.chain('u_1'),
    me: await store.me('u_1'),
    machines: await store.machines('u_1'),
    ended: await store.ended('u_1'),
    keys: Object.keys(localStorage).filter((k) => k !== 'lem.lock-outs.v1'),
  });
  const nothing = { chain: null, me: null, machines: [], ended: [], keys: [] };

  it.each([
    ['nobody signed in', null],
    ['the next sign-in', 'sd_2'],
  ])('is nothing of Lock, with %s', async (_, session) => {
    const { lock } = await unlocked(short('sd_1'));
    keepAnswer('u_1', 'here', m.chain?.state.lockId ?? new Uint8Array());
    noteMade('u_1', 'AAAA', { lockId: 'AAAA', machines: ['mch_1'] });
    localStorage.setItem('lem.passkey-transports.v1', '[]');
    lock.close();
    await clearUntrusted(session, store);
    expect(await everything()).toEqual(nothing);
  });

  it('is all of it while that sign-in goes on, and once they trust it', async () => {
    const { lock, trust } = await unlocked(short('sd_1'));
    await clearUntrusted('sd_1', store);
    expect(await store.chain('u_1')).not.toBeNull();
    trust.say(trusted('sd_1'));
    lock.close();
    await clearUntrusted(null, store);
    expect(await store.chain('u_1')).not.toBeNull();
    expect(await store.me('u_1')).not.toBeNull();
  });

  it('is a Change that no machine has shown it took, with its history and the keys it goes by', async () => {
    const { lock } = await unlocked(short('sd_1'));
    cp.drop = (q) => q.request.length > 92;
    await lock.change({ signOut: true }, phone, ALL);
    lock.close();
    await clearUntrusted(null, store);
    expect(await store.me('u_1')).toBeNull();
    expect(await store.pending('u_1')).not.toBeNull();
    expect(await store.chain('u_1')).not.toBeNull();
    expect(await store.machines('u_1')).toHaveLength(1);
    expect(flagOf('u_1')).toBe('on');
    cp.drop = () => false;
    const next = await visit(short('sd_2'));
    next.lock.online(ALL);
    await vi.waitFor(async () => expect(await store.pending('u_1')).toBeNull());
    await quiet();
    next.lock.close();
    await clearUntrusted(null, store);
    expect(await everything()).toEqual(nothing);
  });

  it('is cleared at a later visit where it failed', async () => {
    (await unlocked(short('sd_1'))).lock.close();
    const { forget } = store;
    store.forget = () => Promise.reject(new Error('disk'));
    await clearUntrusted(null, store);
    expect(await store.chain('u_1')).not.toBeNull();
    store.forget = forget;
    await clearUntrusted(null, store);
    expect(await everything()).toEqual(nothing);
  });

  it('has the names deleted at a later visit too, where another page held on to them', async () => {
    // The names, and the terminals' last screens.
    const DATABASES = 2;
    (await unlocked(short('sd_1'))).lock.close();
    const deleteDatabase = vi.fn((): { onsuccess?: () => void } => {
      throw new Error('blocked');
    });
    vi.stubGlobal('indexedDB', { deleteDatabase });
    await clearUntrusted(null, store);
    expect(deleteDatabase).toHaveBeenCalledTimes(DATABASES);
    deleteDatabase.mockImplementation(() => {
      const r: { onsuccess?: () => void } = {};
      queueMicrotask(() => r.onsuccess?.());
      return r;
    });
    await clearUntrusted(null, store);
    await clearUntrusted(null, store);
    expect(deleteDatabase).toHaveBeenCalledTimes(2 * DATABASES);
    vi.stubGlobal('indexedDB', undefined);
  });
});
