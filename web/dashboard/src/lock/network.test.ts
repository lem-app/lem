// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { decodeBase64Url, encodeBase64Url, humanFingerprint } from '@lem/runtime/lem-protocol.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineSummary } from '@/api/types';
import {
  FakeAuthenticator,
  FakeControlPlane,
  LockedMachine,
  lockPage,
  makeLock,
  memoryStorage,
  MemoryLockStore,
  MemoryNamesStore,
  type MadeLock,
} from '@/test-lock';
import { holdStill, quiet } from '@/test-still';
import { loadChain, type OwnChain } from './chain';
import { same } from './codec';
import type { LockKeeper } from './core';
import { LockStop, type KeeperDeps } from './keeper';
import { createdPasskey, decodeSigned } from './passkey';
import { decodeRoster, LAST_SEQ, rosterMachine, type RosterMachine } from './roster';
import { forgetPasses } from './store';
import { newRoster } from './touch';

holdStill();

let now = 0;
beforeEach(() => {
  now = 1_800_000_000;
});

const listed = (...ids: string[]) =>
  ids.map((machine_id) => ({ machine_id, online: true, status: 'active' }) as unknown as MachineSummary);

class Browser {
  readonly storage = memoryStorage();
  readonly store = new MemoryLockStore();
  readonly names = new MemoryNamesStore();
  lock: LockKeeper;

  constructor(readonly cp: FakeControlPlane) {
    vi.stubGlobal('localStorage', this.storage);
    this.lock = this.page();
  }

  page(o: Partial<KeeperDeps> = {}): LockKeeper {
    return lockPage(this.cp, { store: this.store, names: this.names, clock: () => now, ...o });
  }
}

const at = (m: LockedMachine) => m.roster?.list.machines.map((x) => x.id) ?? null;
const net = (l: LockKeeper) => l.view.network;
/** The press of a person who sees what this page shows now. */
const sign = (l: LockKeeper, ids: string[], k: Pick<FakeAuthenticator, 'touch'>, all: MachineSummary[]) =>
  l.signNetwork(net(l)?.head, ids, k, all);
const stopped = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (e) {
    return e instanceof LockStop ? e.what : e;
  }
};

/** Lock turned on here, on all of these, each of which keeps a list. */
async function world(...ids: string[]) {
  const w = await locked(true, ids);
  await vi.waitFor(() => expect(net(w.b.lock)).not.toBeNull());
  await quiet();
  w.phone.touches = 0;
  return w;
}

async function locked(networks: boolean, ids: readonly string[], versions: Record<string, number> = {}) {
  const machines = await Promise.all(
    ids.map((id) => LockedMachine.make(id, { keyVersion: versions[id] ?? 1 })),
  );
  for (const m of machines) m.networks = networks;
  const cp = new FakeControlPlane(machines, () => now);
  const all = listed(...ids);
  const b = new Browser(cp);
  const phone = new FakeAuthenticator();
  await b.lock.turnOn(phone, 'Lem', all, (again) => again('Mac'));
  b.lock.online(all);
  return { cp, machines, all, b, phone };
}

/** The control plane leaves this machine's list out of each question, or connects it at a version from before. */
function strip(m: LockedMachine): void {
  const answer = m.answer.bind(m);
  m.answer = (request, q) => answer(request, { ...q, roster: undefined });
}

/** Another passkey of the same person, added to the lock. */
async function addPasskey(b: Browser, phone: FakeAuthenticator, all: MachineSummary[]): Promise<void> {
  const add = createdPasskey(await new FakeAuthenticator().create(b.lock.newPasskey('Lem')), now);
  await b.lock.made(add.credentialId, false);
  expect(await b.lock.change({ add, name: 'Key' }, phone, all)).toBe('done');
}

/** Another browser of the same person, unlocked. */
async function second(cp: FakeControlPlane, phone: FakeAuthenticator, all: MachineSummary[]) {
  const b = new Browser(cp);
  await b.lock.look(all);
  expect(await b.lock.unlock(phone)).toBe('done');
  b.lock.online(all);
  await quiet();
  return b;
}

const headIn = (c: OwnChain): Uint8Array => c.heads.at(-1) ?? new Uint8Array();
const chainOf = (m: LockedMachine): Promise<OwnChain> => {
  if (m.chain === null) throw new Error('no chain');
  return loadChain(m.chain.state.lockId, m.chain);
};
const keyIn = (m: LockedMachine | undefined, id: string) => m?.roster?.list.machines.find((x) => x.id === id);
const memberOf = (m: LockedMachine): Promise<RosterMachine> =>
  rosterMachine({ machineId: m.id, keyVersion: m.keyVersion, machineKey: m.machineKey });

describe('the machines in the network', () => {
  it('are what one touch signs, and each machine takes it alone', async () => {
    const { cp, machines, all, b, phone } = await world('m_a', 'm_b');
    expect(net(b.lock)).toMatchObject({ members: [], were: [], may: ['m_a', 'm_b'], waiting: [] });
    const takes = machines.map((m) => vi.spyOn(m, 'take'));
    expect(await sign(b.lock, ['m_b', 'm_a'], phone, all)).toBe('done');
    expect(phone.touches).toBe(1);
    expect(machines.map(at)).toEqual([
      ['m_a', 'm_b'],
      ['m_a', 'm_b'],
    ]);
    for (const t of takes)
      expect(t.mock.calls.map(([x]) => Object.keys(x).sort())).toEqual([['changes', 'head', 'roster']]);
    expect(net(b.lock)).toMatchObject({ members: ['m_a', 'm_b'], waiting: [], split: [] });
    // To the control plane it is one more sealed request.
    expect(cp.requests.some((q) => 'roster' in q && Object.keys(q.roster ?? {}).includes('machines'))).toBe(
      false,
    );
  });

  it('name who has yet to take the newest list, until that machine is there and signs for it', async () => {
    const { cp, machines, all, b, phone } = await world('m_a', 'm_b');
    await sign(b.lock, ['m_a', 'm_b'], phone, all);
    const down = all.map((m) => ({ ...m, online: m.machine_id === 'm_a' }));
    cp.drop = (q) => q.machine_id === 'm_b';
    b.lock.online(down);
    expect(await sign(b.lock, ['m_a'], phone, down)).toBe('done');
    expect(machines.map(at)).toEqual([['m_a'], ['m_a', 'm_b']]);
    expect(net(b.lock)?.waiting).toEqual(['m_b']);
    cp.drop = () => false;
    b.lock.online(all);
    await vi.waitFor(() => expect(net(b.lock)?.waiting).toEqual([]));
    expect(machines.map(at)).toEqual([['m_a'], ['m_a']]);
    expect(phone.touches).toBe(2);
  });

  it('are known to every browser from the machines, and none undoes a list it had not seen', async () => {
    const { cp, all, b, phone } = await world('m_a', 'm_b');
    const other = await second(cp, phone, all);
    await sign(b.lock, ['m_a'], phone, all);
    const touches = phone.touches;
    expect(net(other.lock)?.members).toEqual([]);
    expect(await sign(other.lock, [], phone, all)).toBe('lost');
    expect(phone.touches).toBe(touches);
    expect(net(other.lock)?.members).toEqual(['m_a']);
  });

  it('are kept over a visit', async () => {
    const { b, phone, all } = await world('m_a');
    await sign(b.lock, ['m_a'], phone, all);
    const later = b.page();
    await vi.waitFor(() => expect(net(later)?.members).toEqual(['m_a']));
  });

  it('are nobody after a new epoch, and what they were is there to sign again', async () => {
    const { machines, all, b, phone } = await world('m_a', 'm_b');
    await sign(b.lock, ['m_a'], phone, all);
    await sign(b.lock, ['m_a', 'm_b'], phone, all);
    expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    expect(machines.map(at)).toEqual([null, null]);
    expect(net(b.lock)).toMatchObject({ members: [], were: ['m_a', 'm_b'], waiting: [] });
    const [n] = [phone.touches];
    expect(await sign(b.lock, ['m_a'], phone, all)).toBe('done');
    expect(phone.touches).toBe(n + 1);
    expect(machines.map((m) => m.roster?.list.seq)).toEqual([1, 1]);
    expect(net(b.lock)).toMatchObject({ members: ['m_a'], were: [] });
  });

  it('are left as they were by a dialog that is closed', async () => {
    const { machines, all, b, phone } = await world('m_a');
    phone.refuse = true;
    expect(await sign(b.lock, ['m_a'], phone, all)).toBe('declined');
    expect(machines.map(at)).toEqual([null]);
    expect(net(b.lock)?.members).toEqual([]);
  });

  it('need a machine that is there', async () => {
    const { cp, b, phone } = await world('m_a');
    cp.drop = () => true;
    expect(await sign(b.lock, ['m_a'], phone, listed('m_a'))).toBe('no-machine');
    expect(phone.touches).toBe(0);
  });
});

describe('where no machine keeps such a list', () => {
  it('nobody hears of one and none is given a machine', async () => {
    const { cp, machines, all, b, phone } = await locked(false, ['m_a', 'm_b']);
    await quiet();
    const takes = machines.map((m) => vi.spyOn(m, 'take'));
    now += 3600;
    await b.lock.look(all);
    await quiet();
    expect(net(b.lock)).toBeNull();
    for (const t of takes) expect(t).not.toHaveBeenCalled();
    const other = await second(cp, phone, all);
    expect(net(other.lock)).toBeNull();
    const touches = phone.touches;
    expect(await sign(b.lock, ['m_b'], phone, all)).toBe('no-machine');
    expect(phone.touches).toBe(touches);
  });
});

describe('against the control plane', () => {
  it('a machine that only it has named is in no list', async () => {
    const { cp, all, b, phone } = await world('m_a');
    const planted = await LockedMachine.make('m_x');
    planted.networks = true;
    const chain = await chainOf(cp.machines.get('m_a') as LockedMachine);
    await planted.lock(chain.state.lockId, chain);
    cp.machines.set('m_x', planted);
    const more = [...all, ...listed('m_x')];
    b.lock.online(more);
    await vi.waitFor(() => expect(b.lock.view.machines.get('m_x')?.stands).toBe('locked'));
    expect(net(b.lock)?.may).toEqual(['m_a']);
    expect(await stopped(sign(b.lock, ['m_a', 'm_x'], phone, more))).toBe('identity');
    expect(phone.touches).toBe(0);
  });

  it('one under another key than it was signed with is shown as such, and its new key is not signed', async () => {
    const { cp, machines, all, b, phone } = await world('m_a', 'm_b');
    await sign(b.lock, ['m_a', 'm_b'], phone, all);
    const other = await second(cp, phone, all);
    const swapped = await LockedMachine.make('m_b');
    swapped.networks = true;
    const chain = await chainOf(cp.machines.get('m_a') as LockedMachine);
    await swapped.lock(chain.state.lockId, chain);
    cp.machines.set('m_b', swapped);
    // A browser that never met m_b takes the first key it is shown.
    const fresh = await second(cp, phone, all);
    expect(net(fresh.lock)).toMatchObject({ members: ['m_a'], rekeyed: ['m_b'] });
    const signed = await memberOf(machines[1] as LockedMachine);
    expect(await sign(fresh.lock, ['m_a', 'm_b'], phone, all)).toBe('done');
    expect(keyIn(machines[0], 'm_b')).toEqual(signed);
    expect(await sign(fresh.lock, ['m_a'], phone, all)).toBe('done');
    expect(net(fresh.lock)?.may).toEqual(['m_a']);
    expect(await stopped(sign(fresh.lock, ['m_a', 'm_b'], phone, all))).toBe('identity');
    expect(net(other.lock)).toMatchObject({ members: ['m_a', 'm_b'], rekeyed: [] });
  });

  it('nor is it signed for one that was in the network before a new epoch', async () => {
    const { cp, machines, all, b, phone } = await world('m_a', 'm_b');
    await sign(b.lock, ['m_a', 'm_b'], phone, all);
    const swapped = await LockedMachine.make('m_b');
    swapped.networks = true;
    const chain = await chainOf(machines[0] as LockedMachine);
    await swapped.lock(chain.state.lockId, chain);
    cp.machines.set('m_b', swapped);
    const fresh = await second(cp, phone, all);
    await fresh.lock.change({ signOut: true }, phone, all);
    await quiet();
    expect(net(fresh.lock)).toMatchObject({ members: [], were: ['m_a'], may: ['m_a'] });
    expect(await stopped(sign(fresh.lock, ['m_a', 'm_b'], phone, all))).toBe('identity');
  });

  it('and after a new epoch the key that was compared here comes before the one from before', async () => {
    const { cp, machines, all, b, phone } = await world('m_a', 'm_b');
    await sign(b.lock, ['m_a', 'm_b'], phone, all);
    const [m] = machines as [LockedMachine];
    const chain = await chainOf(m);
    const anew = await LockedMachine.make('m_b');
    anew.networks = true;
    await anew.lock(chain.state.lockId, chain);
    cp.machines.set('m_b', anew);
    await b.lock.look(all);
    await b.lock.forget('m_b');
    await b.lock.added('m_b', anew.machineKey, 1);
    await b.lock.change({ signOut: true }, phone, all);
    await quiet();
    expect(net(b.lock)).toMatchObject({ members: [], were: ['m_a'] });
    expect(await sign(b.lock, ['m_a', 'm_b'], phone, all)).toBe('done');
    expect(keyIn(m, 'm_b')).toEqual(await memberOf(anew));
  });

  // Each: what a machine says it holds, though no machine under this lock could have taken it.
  const FALSE = {
    'signed with a passkey of another lock': async (chain: OwnChain, a: RosterMachine) => {
      const other: MadeLock = await makeLock({ now });
      const o = await loadChain(other.lockId, other.history);
      return newRoster(o, 9, [a], other.phone.touch).then((s) => ({ s, seq: 9, chain }));
    },
    'older than the one here': async (chain: OwnChain, a: RosterMachine, phone: FakeAuthenticator) => ({
      s: await newRoster(chain, 1, [a], phone.touch),
      seq: 1,
      chain,
    }),
    'that is no list at all': async (chain: OwnChain) => ({ s: new Uint8Array(300), seq: 9, chain }),
  };
  it.each(Object.entries(FALSE))('a list %s changes nothing here', async (_, make) => {
    const { cp, machines, all, b, phone } = await world('m_a', 'm_b');
    const [m] = machines as [LockedMachine, LockedMachine];
    await sign(b.lock, ['m_b'], phone, all);
    await sign(b.lock, ['m_a', 'm_b'], phone, all);
    const chain = await chainOf(m);
    const { s, seq } = await make(chain, await memberOf(m), phone);
    const signed = encodeBase64Url(s);
    m.take = () => Promise.resolve(undefined);
    m.roster = { list: { seq } as never, head: encodeBase64Url(new Uint8Array(32).fill(7)), signed };
    now += 3600;
    const asked = cp.requests.length;
    b.lock.online(all);
    await vi.waitFor(() => expect(cp.requests.length).toBeGreaterThan(asked));
    await quiet();
    expect(net(b.lock)).toMatchObject({ members: ['m_a', 'm_b'], waiting: ['m_a'] });
  });

  it('another key that answers for a machine confirms nothing', async () => {
    const { cp, all, b, phone } = await world('m_a', 'm_b');
    await sign(b.lock, ['m_a', 'm_b'], phone, all);
    const liar = await LockedMachine.make('m_b');
    liar.networks = true;
    const real = cp.machines.get('m_b') as LockedMachine;
    const chain = await chainOf(real);
    await liar.lock(chain.state.lockId, chain);
    cp.machines.set('m_b', liar);
    await sign(b.lock, ['m_a'], phone, all);
    liar.roster = (cp.machines.get('m_a') as LockedMachine).roster;
    await stopped(b.lock.look(all));
    await quiet();
    expect(net(b.lock)?.waiting).toEqual(['m_b']);
  });

  it('one that keeps the list from a machine is seen to', async () => {
    const { machines, all, b, phone } = await world('m_a', 'm_b');
    await sign(b.lock, ['m_a', 'm_b'], phone, all);
    const [, m] = machines as [LockedMachine, LockedMachine];
    m.take = () => Promise.resolve(undefined);
    await sign(b.lock, ['m_a'], phone, all);
    expect(net(b.lock)).toMatchObject({ members: ['m_a'], waiting: ['m_b'], split: [] });
  });

  it('one that hides what a machine has of the list says nothing for that machine', async () => {
    const { machines, all, b, phone } = await world('m_a', 'm_b');
    await sign(b.lock, ['m_a', 'm_b'], phone, all);
    const [, m] = machines as [LockedMachine, LockedMachine];
    strip(m);
    // It takes no older list than the one it has signed for.
    await b.lock.look(all);
    await quiet();
    expect(net(b.lock)?.waiting).toEqual([]);
    const take = vi.spyOn(m, 'take');
    expect(await sign(b.lock, ['m_a'], phone, all)).toBe('done');
    expect(at(m)).toEqual(['m_a', 'm_b']);
    expect(net(b.lock)?.waiting).toEqual(['m_b']);
    expect(take).not.toHaveBeenCalled();
    // A page that has only what the machine signs now knows no more.
    now += 3600;
    const later = b.page();
    await later.look(all);
    await quiet();
    expect(net(later)?.waiting).toEqual(['m_b']);
  });

  it('and is asked again as the page reads its machines anew, when it can say so', async () => {
    const { machines, all, b, phone } = await world('m_a', 'm_b');
    await sign(b.lock, ['m_a', 'm_b'], phone, all);
    const [, m] = machines as [LockedMachine, LockedMachine];
    const { answer } = m;
    strip(m);
    await sign(b.lock, ['m_a'], phone, all);
    await quiet();
    expect(net(b.lock)?.waiting).toEqual(['m_b']);
    m.answer = answer;
    now += 30;
    b.lock.online(all);
    await quiet();
    expect(net(b.lock)?.waiting).toEqual([]);
  });

  it('one that never says it is asked twice a minute at the most, however often the page reads its machines', async () => {
    const { machines, all, b, phone } = await world('m_a', 'm_b');
    await sign(b.lock, ['m_a', 'm_b'], phone, all);
    const [, m] = machines as [LockedMachine, LockedMachine];
    strip(m);
    await sign(b.lock, ['m_a'], phone, all);
    await quiet();
    const asked = vi.spyOn(m, 'answer');
    for (let s = 0; s < 300; s += 5) {
      now += 5;
      b.lock.online(all);
      await quiet();
    }
    expect(net(b.lock)?.waiting).toEqual(['m_b']);
    expect(asked).toHaveBeenCalledTimes(10);
  });

  it('nor for one that never spoke of a list, and the list is there though only such machines are left', async () => {
    const { machines, all, b, phone } = await locked(true, ['m_a', 'm_b']);
    strip(machines[1] as LockedMachine);
    await b.lock.look(all);
    await vi.waitFor(() => expect(net(b.lock)).not.toBeNull());
    await quiet();
    await sign(b.lock, ['m_a', 'm_b'], phone, all);
    expect(net(b.lock)?.waiting).toEqual(['m_b']);
    await b.lock.forget('m_a');
    expect(net(b.lock)).toMatchObject({ members: ['m_a', 'm_b'], waiting: ['m_b', 'm_a'] });
    await b.lock.forget('m_b');
    expect(net(b.lock)).toMatchObject({ members: ['m_a', 'm_b'], waiting: ['m_a', 'm_b'] });
  });

  it('what a machine had signed before Lock was off there says nothing of now', async () => {
    const { machines, all, b, phone } = await world('m_a', 'm_b');
    await sign(b.lock, ['m_a', 'm_b'], phone, all);
    const [, m] = machines as [LockedMachine, LockedMachine];
    strip(m);
    const { chain } = m;
    await m.unlock();
    await b.lock.look(all);
    await quiet();
    expect(net(b.lock)?.waiting).toEqual([]);
    if (chain === null) throw new Error('no chain');
    await m.lock(chain.state.lockId, chain);
    await b.lock.look(all);
    await quiet();
    expect(b.lock.view.machines.get('m_b')).toMatchObject({ stands: 'locked', inStep: false });
    expect(net(b.lock)?.waiting).toEqual(['m_b']);
  });

  it('a machine that this browser never met is named, in the newest list or in one before', async () => {
    const { cp, all, b, phone } = await world('m_a', 'm_b', 'm_c', 'm_d');
    await sign(b.lock, ['m_a', 'm_b', 'm_c', 'm_d'], phone, all);
    cp.drop = (q) => ['m_c', 'm_d'].includes(q.machine_id);
    const few = all.map((m) => ({ ...m, online: ['m_a', 'm_b'].includes(m.machine_id) }));
    const other = await second(cp, phone, few);
    expect(net(other.lock)?.members).toEqual(['m_a', 'm_b', 'm_c', 'm_d']);
    expect(await sign(other.lock, ['m_a', 'm_c'], phone, few)).toBe('done');
    expect(net(other.lock)?.waiting).toEqual(['m_c', 'm_d']);
  });

  it('one that another browser took out of the list and the account is waited for no more', async () => {
    const { cp, all, b, phone } = await world('m_a', 'm_b', 'm_c');
    await sign(b.lock, ['m_a', 'm_b', 'm_c'], phone, all);
    const other = await second(cp, phone, all);
    cp.machines.delete('m_b');
    const few = listed('m_a', 'm_c');
    other.lock.online(few);
    expect(await sign(other.lock, ['m_a', 'm_c'], phone, few)).toBe('done');
    now += 3600;
    b.lock.online(few);
    await b.lock.look(few);
    await quiet();
    expect(net(b.lock)).toMatchObject({ members: ['m_a', 'm_c'], waiting: [] });
    expect(await sign(b.lock, ['m_a'], phone, few)).toBe('done');
    expect(net(b.lock)?.waiting).toEqual([]);
  });

  it('one that the control plane alone says is gone is waited for', async () => {
    const { cp, all, b, phone } = await world('m_a', 'm_b', 'm_c');
    await sign(b.lock, ['m_a', 'm_b', 'm_c'], phone, all);
    cp.machines.delete('m_b');
    const few = listed('m_a', 'm_c');
    b.lock.online(few);
    expect(await sign(b.lock, ['m_a', 'm_b'], phone, few)).toBe('done');
    await quiet();
    expect(net(b.lock)).toMatchObject({ members: ['m_a', 'm_b'], waiting: ['m_b'] });
  });

  it('one that was switched off and is hidden before it heard of it is named again once it is back', async () => {
    const { machines, all, b, phone } = await world('m_a', 'm_b', 'm_c');
    await sign(b.lock, ['m_a', 'm_b', 'm_c'], phone, all);
    const [, m] = machines as [LockedMachine, LockedMachine];
    m.take = () => Promise.resolve(undefined);
    await sign(b.lock, ['m_a', 'm_c'], phone, all);
    b.lock.online(listed('m_a', 'm_c'));
    await quiet();
    expect(net(b.lock)?.waiting).toEqual([]);
    b.lock.online(all);
    await quiet();
    expect(net(b.lock)?.waiting).toEqual(['m_b']);
  });

  it('and one that a list left out while it is in the account still, before that is known too', async () => {
    const { machines, all, b, phone } = await world('m_a', 'm_b', 'm_c');
    await sign(b.lock, ['m_a', 'm_b', 'm_c'], phone, all);
    const [, m] = machines as [LockedMachine, LockedMachine];
    m.take = () => Promise.resolve(undefined);
    await sign(b.lock, ['m_a', 'm_c'], phone, all);
    expect(net(b.lock)?.waiting).toEqual(['m_b']);
    const later = b.page();
    await vi.waitFor(() => expect(net(later)?.waiting).toEqual(['m_b']));
  });

  it('a list that comes as the person presses stops the press, and is there to see', async () => {
    const { cp, machines, all, b, phone } = await world('m_a', 'm_b', 'm_c');
    await sign(b.lock, ['m_a', 'm_b', 'm_c'], phone, all);
    const other = await second(cp, phone, all);
    await sign(other.lock, ['m_a', 'm_b'], phone, all);
    await quiet();
    const touches = phone.touches;
    const keep = b.store.keepRoster;
    let pressed: Promise<unknown> | undefined;
    b.store.keepRoster = async (...x) => {
      expect(net(b.lock)?.members).toEqual(['m_a', 'm_b', 'm_c']);
      pressed ??= sign(b.lock, ['m_a', 'm_c'], phone, all);
      return keep(...x);
    };
    now += 3600;
    await b.lock.look(all);
    expect(await pressed).toBe('lost');
    expect(phone.touches).toBe(touches);
    expect(machines.map(at)).toEqual([
      ['m_a', 'm_b'],
      ['m_a', 'm_b'],
      ['m_a', 'm_b'],
    ]);
    expect(net(b.lock)?.members).toEqual(['m_a', 'm_b']);
  });

  /** Another browser took m_b in again under a new key. Here the old one is still the key that was compared. */
  async function rekeyed(version: { old: number; anew: number }) {
    const w = await locked(true, ['m_a', 'm_b', 'm_c', 'm_d'], { m_b: version.old });
    await vi.waitFor(() => expect(net(w.b.lock)).not.toBeNull());
    const { cp, machines, all, b, phone } = w;
    await sign(b.lock, ['m_a', 'm_b', 'm_c'], phone, all);
    const [m, , c] = machines as [LockedMachine, LockedMachine, LockedMachine];
    const chain = await chainOf(m);
    const anew = await LockedMachine.make('m_b', { keyVersion: version.anew });
    anew.networks = true;
    await anew.lock(chain.state.lockId, chain);
    const elsewhere = await Promise.all([m, anew, c].map(memberOf));
    const roster = encodeBase64Url(await newRoster(chain, 2, elsewhere, phone.touch));
    await m.take({ head: encodeBase64Url(headIn(chain)), changes: [], roster });
    cp.machines.set('m_b', anew);
    now += 3600;
    await b.lock.look(all);
    await quiet();
    expect(net(b.lock)).toMatchObject({ members: ['m_a', 'm_c'], rekeyed: ['m_b'] });
    return { ...w, m, anew };
  }

  // The control plane names the version of a key, and can have given the old one any.
  describe.each([
    ['a later', { old: 1, anew: 2 }],
    ['an earlier', { old: 9, anew: 2 }],
    ['the same', { old: 2, anew: 2 }],
  ])('a new key in the list, of %s version than the old one here', (_, version) => {
    it.each([
      ['that adds a machine', ['m_a', 'm_b', 'm_c', 'm_d']],
      ['in the card of the network', ['m_a', 'm_b', 'm_d']],
      ['for a machine that is removed', ['m_a', 'm_b']],
    ])('stays through a touch %s', async (_, ids) => {
      const { all, b, phone, m, anew } = await rekeyed(version);
      expect(await sign(b.lock, ids, phone, all)).toBe('done');
      expect(keyIn(m, 'm_b')).toEqual(await memberOf(anew));
      expect(net(b.lock)?.rekeyed).toEqual(['m_b']);
    });

    it('is verified here once a person has compared it, and not by the old one that they compared', async () => {
      const { b, anew } = await rekeyed(version);
      expect(net(b.lock)?.verified).toEqual([]);
      expect(await b.lock.trust('m_b', await humanFingerprint(anew.machineKey))).toBe(true);
      expect(net(b.lock)).toMatchObject({ members: ['m_a', 'm_b', 'm_c'], rekeyed: [], verified: [] });
    });
  });

  it('a new key that this browser met first is verified once a person has compared it, on each visit that it answers', async () => {
    const { cp, all, b, phone } = await world('m_a', 'm_b');
    await sign(b.lock, ['m_a', 'm_b'], phone, all);
    const anew = await LockedMachine.make('m_b', { keyVersion: 2 });
    anew.networks = true;
    const chain = await chainOf(cp.machines.get('m_a') as LockedMachine);
    await anew.lock(chain.state.lockId, chain);
    cp.machines.set('m_b', anew);
    const fresh = await second(cp, phone, all);
    expect(net(fresh.lock)).toMatchObject({ rekeyed: ['m_b'], verified: [] });
    expect(await fresh.lock.trust('m_b', await humanFingerprint(anew.machineKey))).toBe(true);
    expect(net(fresh.lock)).toMatchObject({ rekeyed: ['m_b'], verified: ['m_b'] });
    const later = fresh.page();
    later.online([]);
    await vi.waitFor(() => expect(net(later)).toMatchObject({ rekeyed: ['m_b'], verified: [] }));
    await later.look(all);
    await vi.waitFor(() => expect(net(later)).toMatchObject({ rekeyed: ['m_b'], verified: ['m_b'] }));
  });

  it.each([
    { old: 1, anew: 2 },
    { old: 9, anew: 2 },
    { old: 2, anew: 2 },
  ])(
    'nor is it by the old one before the machine has answered on this visit, at versions %o',
    async (version) => {
      const { b } = await rekeyed(version);
      const later = b.page();
      later.online([]);
      await vi.waitFor(() => expect(net(later)).toMatchObject({ rekeyed: ['m_b'], verified: [] }));
    },
  );

  it.each([1, 2])(
    'a key that the person has compared here gets in by off and on alone, at version %s',
    async (version) => {
      const { cp, machines, all, b, phone } = await world('m_a', 'm_b', 'm_c');
      await sign(b.lock, ['m_a', 'm_b'], phone, all);
      const [m, old] = machines as [LockedMachine, LockedMachine];
      const chain = await chainOf(m);
      const anew = await LockedMachine.make('m_b', { keyVersion: version });
      anew.networks = true;
      await anew.lock(chain.state.lockId, chain);
      cp.machines.set('m_b', anew);
      await b.lock.look(all);
      await b.lock.forget('m_b');
      await b.lock.added('m_b', anew.machineKey, version);
      expect(net(b.lock)?.rekeyed).toEqual(['m_b']);
      expect(await sign(b.lock, ['m_a', 'm_b', 'm_c'], phone, all)).toBe('done');
      expect(keyIn(m, 'm_b')).toEqual(await memberOf(old));
      expect(net(b.lock)?.rekeyed).toEqual(['m_b']);
      expect(await sign(b.lock, ['m_a', 'm_c'], phone, all)).toBe('done');
      expect(await sign(b.lock, ['m_a', 'm_b', 'm_c'], phone, all)).toBe('done');
      expect(keyIn(m, 'm_b')).toEqual(await memberOf(anew));
      expect(net(b.lock)).toMatchObject({ members: ['m_a', 'm_b', 'm_c'], rekeyed: [] });
    },
  );

  it('a list that a machine refuses is not handed to it again', async () => {
    const { machines, all, b, phone } = await world('m_a', 'm_b');
    const [, m] = machines as [LockedMachine, LockedMachine];
    const take = vi.fn(async () => {
      m['rosterRefused'] = 'refused' as const;
      return undefined;
    });
    m.take = take;
    await sign(b.lock, ['m_a'], phone, all);
    await quiet();
    now += 30;
    b.lock.online(all);
    await quiet();
    expect(take).toHaveBeenCalledTimes(1);
    expect(net(b.lock)?.waiting).toEqual(['m_b']);
  });
});

describe('what a list left out', () => {
  it('is still known after a new epoch', async () => {
    const { all, b, phone } = await world('m_a', 'm_b');
    await sign(b.lock, ['m_a', 'm_b'], phone, all);
    await sign(b.lock, ['m_a'], phone, all);
    expect(net(b.lock)?.dropped).toEqual(['m_b']);
    await b.lock.change({ signOut: true }, phone, all);
    expect(net(b.lock)).toMatchObject({ members: [], were: ['m_a'], dropped: ['m_b'] });
  });

  it('and whom one named is of its own lock alone', async () => {
    const { all, b, phone } = await world('m_a', 'm_b');
    await sign(b.lock, ['m_a', 'm_b'], phone, all);
    await sign(b.lock, ['m_a'], phone, all);
    const kept = await b.store.roster('u_1');
    if (kept === null) throw new Error('no list');
    b.store.roster = async () => ({ ...kept, lockId: new Uint8Array(32).fill(9) });
    const other = b.page();
    await vi.waitFor(() => expect(net(other)).not.toBeNull());
    expect(net(other)).toMatchObject({ members: [], were: [], dropped: [] });
  });
});

describe('a press', () => {
  it('takes the last machine out', async () => {
    const { machines, all, b, phone } = await world('m_a', 'm_b');
    await sign(b.lock, ['m_a'], phone, all);
    expect(await sign(b.lock, [], phone, all)).toBe('done');
    expect(machines.map(at)).toEqual([[], []]);
    expect(net(b.lock)).toMatchObject({ members: [], dropped: ['m_a'], waiting: [] });
  });

  it('waits for the Change that is on its way', async () => {
    const { machines, all, b, phone } = await world('m_a');
    const [m] = machines as [LockedMachine];
    m.take = () => Promise.resolve(undefined);
    await addPasskey(b, phone, all);
    const { touches } = phone;
    expect(await sign(b.lock, ['m_a'], phone, all)).toBe('pending');
    expect(phone.touches).toBe(touches);
  });

  it('writes nothing where the person signed out during the touch', async () => {
    const { machines, all, b, phone } = await world('m_a');
    const touch: FakeAuthenticator['touch'] = async (o) => {
      const signed = await phone.touch(o);
      await forgetPasses(b.store);
      return signed;
    };
    expect(await stopped(sign(b.lock, ['m_a'], { touch }, all))).toBe('storage');
    expect(await b.store.roster('u_1')).toBeNull();
    expect(machines.map(at)).toEqual([null]);
  });
});

describe('two lists with one number', () => {
  it('are a split that is named, and the next number ends it', async () => {
    const { machines, all, b, phone } = await world('m_a', 'm_b');
    const [m, n] = machines as [LockedMachine, LockedMachine];
    const chain = await chainOf(m);
    const signed = encodeBase64Url(await newRoster(chain, 1, [await memberOf(n)], phone.touch));
    // The other browser reached m_b alone, and this one m_a alone.
    const one = all.map((x) => ({ ...x, online: x.machine_id === 'm_a' }));
    b.lock.online(one);
    await sign(b.lock, ['m_a'], phone, one);
    await n.take({ head: encodeBase64Url(chain.heads.at(-1) as Uint8Array), changes: [], roster: signed });
    const take = vi.spyOn(n, 'take');
    b.lock.online(all);
    await vi.waitFor(() => expect(net(b.lock)?.split).toEqual(['m_b']));
    expect(take).not.toHaveBeenCalled();
    expect(net(b.lock)).toMatchObject({ members: ['m_a'], waiting: ['m_b'] });
    expect(await sign(b.lock, ['m_a', 'm_b'], phone, all)).toBe('done');
    expect(net(b.lock)).toMatchObject({ members: ['m_a', 'm_b'], waiting: [], split: [] });
  });

  it('of two pages of one browser are one: the second hears that it was late', async () => {
    const { all, b, phone } = await world('m_a', 'm_b');
    const other = b.page();
    await other.look(all);
    const touch = phone.touch;
    const slow: FakeAuthenticator['touch'] = async (o) => {
      const signed = await touch(o);
      expect(await sign(other, ['m_b'], { touch }, all)).toBe('done');
      return signed;
    };
    expect(await sign(b.lock, ['m_a'], { touch: slow }, all)).toBe('lost');
    const kept = await b.store.roster('u_1');
    expect(decodeRoster(decodeSigned(kept?.signed as Uint8Array).statement).machines[0]?.id).toBe('m_b');
  });
});

describe('the last number there is', () => {
  it('names the passkey that took it, asks for no touch, and a new epoch undoes it', async () => {
    const { machines, all, b, phone } = await world('m_a');
    const [m] = machines as [LockedMachine];
    const chain = await chainOf(m);
    const signed = encodeBase64Url(await newRoster(chain, LAST_SEQ, [await memberOf(m)], phone.touch));
    await m.take({ head: encodeBase64Url(chain.heads.at(-1) as Uint8Array), changes: [], roster: signed });
    await b.lock.look(all);
    await vi.waitFor(() => expect(net(b.lock)?.lastBy).not.toBeNull());
    expect(same(net(b.lock)?.lastBy as Uint8Array, phone.credentialId)).toBe(true);
    const touches = phone.touches;
    expect(await stopped(sign(b.lock, [], phone, all))).toBe('refused');
    expect(phone.touches).toBe(touches);
    await b.lock.change({ signOut: true }, phone, all);
    expect(await sign(b.lock, ['m_a'], phone, all)).toBe('done');
    expect(net(b.lock)).toMatchObject({ members: ['m_a'], lastBy: null });
    expect(decodeBase64Url(m.roster?.signed ?? '').length).toBeGreaterThan(0);
  });
});
