// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineSummary } from '@/api/types';
import { noticeText } from '@/components/lock/LockNotice';
import {
  FakeAuthenticator,
  FakeControlPlane,
  LockedMachine,
  lockPage,
  makeLock,
  memoryStorage,
  MemoryLockStore,
} from '@/test-lock';
import { givingUp, holdStill, quiet } from '@/test-still';
import { ASK_MS } from './ask';
import { extend, type Edit, type OwnChain } from './chain';
import type { LockKeeper } from './core';
import { LockStop, type KeeperDeps } from './keeper';
import type { Passkey } from './statements';
import { MAX_LIFE } from './state';
import { forgetPasses } from './store';
import { newChange } from './touch';

const APPLE = Uint8Array.from('fbfc3007154e4ecc8c0b6e020557d7bd'.match(/../g) ?? [], (x) => parseInt(x, 16));
const KEY = 'lem.lock-seen.v1:u_1';

let now = 0;
const clock = () => now;
const listed = (...ids: string[]) =>
  ids.map((machine_id) => ({ machine_id, online: true }) as unknown as MachineSummary);
const go = (again: () => void) => again();

const pages: LockKeeper[] = [];

holdStill();

beforeEach(() => {
  now = 1_800_000_000;
});

// One that still works when its test is over would write its note into the next one's storage.
afterEach(() => {
  for (const p of pages.splice(0)) p.close();
});

class Browser {
  storage = memoryStorage();
  store = new MemoryLockStore();
  lock: LockKeeper;

  constructor(readonly cp: FakeControlPlane) {
    this.lock = this.page();
  }

  here(): this {
    vi.stubGlobal('localStorage', this.storage);
    return this;
  }

  page(o: Partial<KeeperDeps> = {}): LockKeeper {
    this.here();
    this.lock = lockPage(this.cp, { store: this.store, clock, ...o });
    pages.push(this.lock);
    return this.lock;
  }

  // Asks every machine, as opening one does once it refused.
  async hear(): Promise<string | null> {
    this.here();
    await this.lock.look(listed(...this.cp.machines.keys()));
    return this.bar();
  }

  bar(): string | null {
    const { news } = this.lock.view;
    return news === null ? null : noticeText(news);
  }

  async press(marked = false): Promise<void> {
    this.here();
    const { news } = this.lock.view;
    if (news === null) throw new Error('no bar');
    await this.lock.saw(news, marked);
  }

  async unlock(phone: FakeAuthenticator): Promise<void> {
    this.here();
    await this.lock.heed('mch_1', 'pass_required').catch((e: unknown) => {
      if (!(e instanceof LockStop)) throw e;
    });
    expect(await this.lock.unlock(phone, 'mch_1')).toBe('done');
  }
}

// a turned Lock on, and b unlocked with the same passkey: two browsers of one person.
async function two(...ids: string[]) {
  const machines = await Promise.all((ids.length > 0 ? ids : ['mch_1']).map((id) => LockedMachine.make(id)));
  const cp = new FakeControlPlane(machines, clock);
  const [m] = machines;
  if (m === undefined) throw new Error('no machine');
  const all = listed(...machines.map((x) => x.id));
  const phone = new FakeAuthenticator();
  const a = new Browser(cp);
  expect(await a.lock.turnOn(phone, 'Lem', all, go)).toHaveProperty('locked');
  const b = new Browser(cp);
  await b.unlock(phone);
  expect([a.bar(), b.bar()]).toEqual([null, null]);
  return { cp, m, machines, all, phone, a, b };
}

async function passkey(over: Partial<Passkey> = {}): Promise<Passkey> {
  const { passkey: p } = await makeLock({ now });
  return { ...p, aaguid: APPLE, addedAt: now, ...over };
}

// Whoever holds a passkey of the lock, with a page of their own making. browserKey: the one the pass names.
async function stranger(
  machines: readonly LockedMachine[],
  phone: FakeAuthenticator,
  e: Edit,
  browserKey?: Uint8Array,
): Promise<void> {
  const chain = machines[0]?.chain as OwnChain;
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const key = browserKey ?? new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const c = await newChange(
    chain,
    e,
    { accountId: 'u_1', browserKey: key },
    { from: now, until: now + MAX_LIFE },
    phone.touch,
  );
  for (const m of machines) {
    m.chain = await extend(m.chain as OwnChain, [c]);
    if (!m.chain.state.locked) m.state = 'off';
  }
}

const withKey = (m: LockedMachine, ...more: Passkey[]): Edit => ({
  passkeys: [...(m.chain?.state.passkeys ?? []), ...more],
});

describe('a passkey that another browser added', () => {
  it('is told of in every browser but that one, and a press in one says nothing to the others', async () => {
    const { a, b, m, cp, phone, all } = await two();
    const c = new Browser(cp);
    await c.unlock(phone);
    a.here();
    expect(await a.lock.change({ add: await passkey(), name: '' }, phone, all)).toBe('done');
    expect(a.bar()).toBeNull();
    expect(await a.hear()).toBeNull();
    expect(await b.hear()).toMatch(/^Passkey added: Apple Passwords, .*2027\.$/);
    expect(await c.hear()).toBe(b.bar());
    await b.press();
    expect(b.bar()).toBeNull();
    expect(await b.hear()).toBeNull();
    expect(await c.hear()).toMatch(/^Passkey added/);
    expect(m.chain?.changes).toHaveLength(1);
  });

  it('is news though the pass signed with it names this browser', async () => {
    const { b, m, phone } = await two();
    const me = await b.store.me('u_1');
    await stranger([m], phone, withKey(m, await passkey()), me?.browserKey);
    expect(await b.hear()).toMatch(/^Passkey added/);
  });

  it('stays news when this browser adds one of its own after it', async () => {
    const { b, m, phone, all } = await two();
    await stranger([m], phone, withKey(m, await passkey()));
    b.here();
    expect(await b.lock.change({ add: await passkey(), name: '' }, phone, all)).toBe('done');
    expect(b.bar()).toMatch(/^Passkey added: Apple/);
    b.page();
    await vi.waitFor(() => expect(b.bar()).toMatch(/^Passkey added: Apple/));
  });

  it('stays news through a reload, a sign-out, an unlock and any time, until a press', async () => {
    const { b, m, phone } = await two();
    await stranger([m], phone, withKey(m, await passkey()));
    const was = await b.hear();
    await forgetPasses(b.store);
    now += 40 * 24 * 60 * 60;
    b.page();
    await vi.waitFor(() => expect(b.lock.view.state).toBe('locked'));
    expect(b.bar()).toBe(was);
    await b.unlock(phone);
    expect(b.bar()).toBe(was);
    await b.press();
    b.page();
    await vi.waitFor(() => expect(b.lock.view.kept).toBe('known'));
    expect(b.bar()).toBeNull();
  });

  it('and removed before this browser looked is not passed over', async () => {
    const { b, m, phone } = await two();
    const p = await passkey();
    const { passkeys } = m.chain?.state ?? { passkeys: [] };
    await stranger([m], phone, withKey(m, p));
    await stranger([m], phone, { passkeys });
    expect(await b.hear()).toBe('Passkeys changed.');
  });

  it('under a credential ID that was there, with another key, is told of', async () => {
    const { b, m, phone } = await two();
    const p = await passkey();
    await stranger([m], phone, withKey(m, p));
    await b.hear();
    await b.press();
    const { publicKey } = await passkey();
    const [first] = m.chain?.state.passkeys ?? [];
    if (first === undefined) throw new Error('no passkey');
    await stranger([m], phone, { passkeys: [first, { ...p, publicKey }] });
    expect(await b.hear()).toBe('Passkeys changed.');
  });

  it.each([
    ['of 2020', 1_577_836_800],
    ['of next year', 1_800_000_000 + 365 * 86400],
    ['no calendar has', Number.MAX_SAFE_INTEGER],
  ])('with a date %s shows without one', async (_, addedAt) => {
    const { b, m, phone } = await two();
    await stranger([m], phone, withKey(m, await passkey({ addedAt })));
    expect(await b.hear()).toBe('Passkey added: Apple Passwords.');
  });

  it('puts nothing in the bar that whoever added it wrote', async () => {
    const { b, m, phone } = await two();
    const text = new TextEncoder().encode('<b>\u202eAll well</');
    await stranger([m], phone, withKey(m, await passkey({ aaguid: text.slice(0, 16) })));
    expect(await b.hear()).toMatch(/^Passkey added, [^:<]+\.$/);
  });

  it('is told of after 200 Changes', async () => {
    const { b, m, phone } = await two();
    for (let i = 0; i < 199; i++) {
      if (i === 90) await stranger([m], phone, withKey(m, await passkey()));
      await stranger([m], phone, { signOut: true });
    }
    m.part = 64;
    expect(await b.hear()).toMatch(/^Passkey added: Apple/);
  }, 60_000);
});

describe('other Changes', () => {
  it('a removed one, several, and the worst first', async () => {
    const { b, m, phone } = await two();
    const [p, q] = [await passkey(), await passkey()];
    await stranger([m], phone, withKey(m, p, q));
    expect(await b.hear()).toBe('2 passkeys added.');
    await b.press();
    const { passkeys } = m.chain?.state ?? { passkeys: [] };
    await stranger([m], phone, { passkeys: passkeys.slice(0, 2) });
    expect(await b.hear()).toBe('Passkey removed: Apple Passwords.');
    await stranger([m], phone, withKey(m, await passkey()));
    expect(await b.hear()).toBe('Passkeys changed.');
    await stranger([m], phone, { off: true });
    expect(await b.hear()).toBe('Lock turned off.');
    await b.press();
    expect(b.bar()).toBeNull();
  });

  it('signing the others out is none', async () => {
    const { b, m, phone } = await two();
    await stranger([m], phone, { signOut: true });
    expect(await b.hear()).toBeNull();
    await stranger([m], phone, withKey(m, await passkey()));
    expect(await b.hear()).toMatch(/^Passkey added/);
  });

  it('this browser’s own are none, also in a page that never saw them settled', async () => {
    const { b, cp, m, phone, all } = await two();
    cp.drop = (q) => q.request.length > 92;
    b.here();
    expect(await b.lock.change({ add: await passkey(), name: '' }, phone, all)).toBe('done');
    b.lock.close();
    cp.drop = () => false;
    b.page();
    b.lock.online(all);
    await vi.waitFor(() => expect(m.chain?.changes).toHaveLength(1));
    await vi.waitFor(() => expect(b.lock.view.pending).toBeNull());
    expect(b.bar()).toBeNull();
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    expect(b.bar()).toBeNull();
    expect(await b.lock.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toHaveProperty('locked');
    expect(b.bar()).toBeNull();
  });

  it('taken off at the machines themselves: at one it is none, at all of them it is told of once', async () => {
    const { b, machines } = await two('mch_1', 'mch_2');
    await b.hear();
    const [one, other] = machines;
    await one?.unlock();
    expect(await b.hear()).toBeNull();
    await other?.unlock();
    expect(await b.hear()).toBe('Lock turned off.');
    await b.press();
    expect(await b.hear()).toBeNull();
    b.page();
    expect(await b.hear()).toBeNull();
  });

  it('turned off and on elsewhere: nothing is claimed before a passkey of the new lock was used here', async () => {
    const { a, b, phone, all } = await two();
    a.here();
    expect(await a.lock.change({ off: true }, phone, all)).toBe('done');
    const next = new FakeAuthenticator();
    expect(await a.lock.turnOn(next, 'Lem', all, go)).toHaveProperty('locked');
    expect(await b.hear()).toBeNull();
    await b.unlock(next);
    expect(b.bar()).toBe('Lock is on again.');
    b.page();
    await vi.waitFor(() => expect(b.bar()).toBe('Lock is on again.'));
    await b.press();
    expect(b.bar()).toBeNull();
    a.here();
    expect(await a.lock.change({ add: await passkey(), name: '' }, next, all)).toBe('done');
    expect(await b.hear()).toMatch(/^Passkey added/);
  });

  it('in a lock turned on again, a passkey added before this browser unlocked it is counted, and is New', async () => {
    const { a, b, m, phone, all } = await two();
    a.here();
    await a.lock.change({ off: true }, phone, all);
    const next = new FakeAuthenticator();
    await a.lock.turnOn(next, 'Lem', all, go);
    const p = await passkey();
    await stranger([m], next, withKey(m, p));
    await b.hear();
    await b.unlock(next);
    expect(b.bar()).toBe('Lock is on again, with 2 passkeys.');
    expect(b.lock.view.fresh).toEqual([encodeBase64Url(p.credentialId)]);
    await b.press(true);
    expect(b.bar()).toBeNull();
    expect(b.lock.view.fresh).toEqual([encodeBase64Url(p.credentialId)]);
  });

  it('made between "turned on again" and its press are said after it', async () => {
    const { a, b, m, phone, all } = await two();
    a.here();
    await a.lock.change({ off: true }, phone, all);
    const next = new FakeAuthenticator();
    await a.lock.turnOn(next, 'Lem', all, go);
    await b.hear();
    await b.unlock(next);
    await stranger([m], next, withKey(m, await passkey()));
    expect(await b.hear()).toBe('Lock is on again, with 2 passkeys.');
    await b.press();
    expect(b.bar()).toMatch(/^Passkey added/);
  });
});

describe('a browser that has nothing noted', () => {
  it('says how many there are, once, and goes by no date', async () => {
    const { b, m, cp, phone } = await two();
    await stranger([m], phone, withKey(m, await passkey(), await passkey({ addedAt: 1_577_836_800 })));
    const c = new Browser(cp);
    await c.unlock(phone);
    expect(c.bar()).toBe('Lock has 3 passkeys.');
    c.page();
    await vi.waitFor(() => expect(c.bar()).toBe('Lock has 3 passkeys.'));
    await c.press();
    expect(await c.hear()).toBeNull();
    // One that knew the lock before there was a note, or whose note was wiped.
    b.storage.removeItem(KEY);
    b.page();
    expect(await b.hear()).toMatch(/passkeys/);
  });

  it('says nothing of the only passkey, which was just used', async () => {
    const { b, cp, phone } = await two();
    expect(b.bar()).toBeNull();
    const c = new Browser(cp);
    c.here();
    c.storage.setItem(KEY, '{"lock":3');
    await c.unlock(phone);
    expect(c.bar()).toBeNull();
  });

  it('still says it after a press on something else, and never of a lock that is off or has one', async () => {
    const { m, cp, phone } = await two();
    await stranger([m], phone, withKey(m, await passkey()));
    const c = new Browser(cp);
    await c.unlock(phone);
    await stranger([m], phone, withKey(m, await passkey()));
    expect(await c.hear()).toMatch(/^Passkey added/);
    await c.press();
    expect(c.bar()).toBe('Lock has 3 passkeys.');
    await stranger([m], phone, { passkeys: (m.chain?.state.passkeys ?? []).slice(0, 1) });
    expect(await c.hear()).toBe('2 passkeys removed.');
    await c.press();
    expect(c.bar()).toBeNull();
    await stranger([m], phone, withKey(m, await passkey()));
    await stranger([m], phone, { off: true });
    expect(await c.hear()).toBe('Lock turned off.');
    await c.press();
    expect(c.bar()).toBeNull();
  });

  it('tells of what came after the first unlock as any other does, before the count was pressed away', async () => {
    const { m, cp, phone } = await two();
    await stranger([m], phone, withKey(m, await passkey()));
    const c = new Browser(cp);
    await c.unlock(phone);
    expect(c.bar()).toBe('Lock has 2 passkeys.');
    await stranger([m], phone, { off: true });
    expect(await c.hear()).toBe('Lock turned off.');
    c.page();
    await vi.waitFor(() => expect(c.bar()).toBe('Lock turned off.'));
  });
});

describe('a control plane', () => {
  it('that keeps back a Change delays the bar and no more: the changed machine lets this browser in only after it', async () => {
    const { b, m, cp, phone } = await two();
    const old = await LockedMachine.make('mch_1');
    b.page({ timers: givingUp(ASK_MS) });
    await stranger([m], phone, withKey(m, await passkey()));
    const ask = {
      cid: 'c',
      permit: 'p',
      resource: 'trm_1',
      action: 'terminal.attach' as const,
      hostFingerprint: new Uint8Array(32),
      browserFingerprint: new Uint8Array(32),
    };
    b.here();
    // What the engine compares before it lets anybody in.
    const headShown = async () => {
      const shown = await m.shown((await b.lock.connection('mch_1', ask)) ?? '');
      return encodeBase64Url(shown?.slice(1, 33) ?? new Uint8Array());
    };
    const headThere = encodeBase64Url(m.chain?.heads.at(-1) ?? new Uint8Array());
    cp.relay = () => [];
    await b.lock.heed('mch_1', 'browser_behind').catch(() => {});
    expect(b.bar()).toBeNull();
    expect(await headShown()).not.toBe(headThere);
    // An answer of its own making, under another key.
    cp.relay = (r) => [r];
    const { chain } = m;
    if (chain === null) throw new Error('no lock');
    await old.lock(chain.state.lockId, chain);
    cp.machines.set('mch_1', old);
    await b.lock.heed('mch_1', 'browser_behind').catch(() => {});
    expect(b.bar()).toBeNull();
    expect(await headShown()).not.toBe(headThere);
    cp.machines.set('mch_1', m);
    const drawn: (string | null)[] = [];
    b.lock.subscribe(() => drawn.push(b.bar()));
    await b.lock.heed('mch_1', 'browser_behind');
    expect(await headShown()).toBe(headThere);
    expect(drawn.at(-1)).toMatch(/^Passkey added/);
  });

  it('that replays the history from before takes back no news, and shows none twice', async () => {
    const { b, m, phone } = await two();
    const before = m.chain;
    await stranger([m], phone, withKey(m, await passkey()));
    const after = m.chain;
    expect(await b.hear()).toMatch(/^Passkey added/);
    m.chain = before;
    expect(await b.hear()).toMatch(/^Passkey added/);
    await b.press();
    m.chain = before;
    expect(await b.hear()).toBeNull();
    m.chain = after;
    expect(await b.hear()).toBeNull();
  });

  it('that makes up a passkey raises no bar', async () => {
    const { b, m, phone } = await two();
    const thief = new FakeAuthenticator();
    const theirs = await makeLock({ now, extra: [...(m.chain?.state.passkeys ?? [])] });
    await stranger([m], phone, withKey(m, await passkey()));
    const forged = new Uint8Array(m.chain?.changes[0] ?? []);
    forged[forged.length - 1] = (forged.at(-1) ?? 0) ^ 1;
    const { report } = m;
    m.report = (from) => ({ ...report.call(m, from), changes: [encodeBase64Url(forged)] });
    expect(await b.hear()).toBeNull();
    m.report = report;
    await m.lock(theirs.lockId, theirs.history);
    expect(await b.hear()).toBeNull();
    expect(thief.touches).toBe(0);
  });

  it('that shows a browser whose history was lost another branch of it hides nothing on that', async () => {
    const { b, m, phone } = await two();
    const before = m.chain;
    await stranger([m], phone, { signOut: true });
    await b.hear();
    m.chain = before;
    await stranger([m], phone, withKey(m, await passkey()));
    b.store = new MemoryLockStore();
    b.page();
    await b.unlock(phone);
    expect(b.bar()).toMatch(/^Passkey added/);
  });
});

describe('the note', () => {
  it('is one for all tabs of a browser', async () => {
    const { b, m, phone } = await two();
    await stranger([m], phone, withKey(m, await passkey()));
    const tab = b.lock;
    await b.hear();
    const other = b.page();
    expect(await b.hear()).toMatch(/^Passkey added/);
    await b.press();
    await tab.look(listed('mch_1'));
    await vi.waitFor(() => expect(tab.view.news).toBeNull());
    expect(other.view.news).toBeNull();
  });

  it('is not moved past what came while the bar was on screen', async () => {
    const { b, m, phone } = await two();
    await stranger([m], phone, withKey(m, await passkey()));
    await b.hear();
    const { news } = b.lock.view;
    await stranger([m], phone, { passkeys: (m.chain?.state.passkeys ?? []).slice(0, 1) });
    await b.hear();
    if (news !== null) await b.lock.saw(news);
    expect(b.bar()).toBe('Passkey removed: Apple Passwords.');
  });

  it('that cannot be written closes the bar on this page, shows it on the next, and fails nothing', async () => {
    const { b, m, phone } = await two();
    b.storage.setItem = () => {
      throw new DOMException('full', 'QuotaExceededError');
    };
    await stranger([m], phone, withKey(m, await passkey()));
    expect(await b.hear()).toMatch(/^Passkey added/);
    await b.press();
    expect(await b.hear()).toBeNull();
    b.page();
    expect(await b.hear()).toMatch(/^Passkey added/);
  });

  it('beside a store that cannot be read is no reason to read it for ever', async () => {
    const { b } = await two();
    const chain = vi.fn(() => Promise.reject(new Error('no database')));
    b.page({ store: Object.assign(new MemoryLockStore(), { chain }) });
    await quiet();
    expect(chain.mock.calls.length).toBeLessThan(3);
    expect(b.lock.view).toMatchObject({ kept: 'unreadable', news: null });
  });

  it('that cannot be written holds in this page though another tab changes the lock', async () => {
    const { b, m, phone } = await two();
    b.storage.setItem = () => {
      throw new DOMException('full', 'QuotaExceededError');
    };
    await stranger([m], phone, withKey(m, await passkey()));
    await b.hear();
    await b.press();
    b.store.wrote();
    await quiet();
    expect(b.bar()).toBeNull();
  });

  it('marks what each look was for, and is looked at no more once that was seen', async () => {
    const { b, m, phone } = await two();
    const [one, other] = [await passkey(), await passkey()];
    for (const p of [one, other]) {
      await stranger([m], phone, withKey(m, p));
      await b.hear();
      const { news } = b.lock.view;
      if (news === null) throw new Error('no bar');
      b.lock.review(news);
      expect(b.lock.view.reviewing).toBe(news);
      await b.press(true);
      expect(b.lock.view.reviewing).toBeNull();
    }
    expect([...b.lock.view.fresh].sort()).toEqual(
      [one, other].map((p) => encodeBase64Url(p.credentialId)).sort(),
    );
  });

  it('marks what the person went to look at until the page goes, and not what they dismissed', async () => {
    const { b, m, phone } = await two();
    const p = await passkey();
    await stranger([m], phone, withKey(m, p));
    await b.hear();
    await b.press(true);
    expect(b.bar()).toBeNull();
    expect(b.lock.view.fresh).toEqual([encodeBase64Url(p.credentialId)]);
    b.page();
    await b.hear();
    expect(b.lock.view.fresh).toEqual([]);
    await stranger([m], phone, withKey(m, await passkey()));
    await b.hear();
    await b.press();
    expect(b.lock.view.fresh).toEqual([]);
  });
});

describe('a page that nobody opened a machine in', () => {
  const loaded = async (b: Browser) => {
    b.page();
    await vi.waitFor(() => expect(b.lock.view.kept).toBe('known'));
  };

  it('asks each machine that has the lock when it is loaded, again after an hour, and not meanwhile', async () => {
    const { b, machines, cp, phone, all } = await two('mch_1', 'mch_2');
    await b.hear();
    await loaded(b);
    const asked = () => new Set(cp.requests.map((q) => q.machine_id));
    const both = new Set(['mch_1', 'mch_2']);
    cp.requests.length = 0;
    await stranger(machines, phone, withKey(machines[0] as LockedMachine, await passkey()));
    b.lock.online(all);
    await vi.waitFor(() => expect(b.bar()).toMatch(/^Passkey added/));
    await vi.waitFor(() => expect(asked()).toEqual(both));
    await vi.waitFor(() => expect(b.lock.view.asking).toBe(false));
    await quiet();
    cp.requests.length = 0;
    now += 600;
    b.lock.online(all);
    await quiet();
    expect(asked()).toEqual(new Set());
    now += 3600;
    b.lock.online(all);
    await vi.waitFor(() => expect(asked()).toEqual(both));
  });

  it('is told by the one machine that has the Change, though another answers without it', async () => {
    const { b, machines, phone, all } = await two('mch_1', 'mch_2');
    await b.hear();
    const [, second] = machines as [LockedMachine, LockedMachine];
    await stranger([second], phone, withKey(second, await passkey()));
    await loaded(b);
    b.lock.online(all);
    await vi.waitFor(() => expect(b.bar()).toMatch(/^Passkey added/));
  });

  it('is told though a machine without the lock answers first', async () => {
    const { b, m, cp, phone, all } = await two();
    await b.hear();
    cp.machines.set('mch_9', await LockedMachine.make('mch_9'));
    await stranger([m], phone, withKey(m, await passkey()));
    await loaded(b);
    b.lock.online([...listed('mch_9'), ...all]);
    await vi.waitFor(() => expect(b.bar()).toMatch(/^Passkey added/));
  });
});
