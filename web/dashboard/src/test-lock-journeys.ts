// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/**
 * Seeded journeys of two browsers, one of them with two tabs, over three machines and one that is added: each
 * step, with all that the page shows after it, what it asked, what was kept and where the machines stand. Any
 * request or answer can be late, and an answer can be lost. In every third the person also starts and stops
 * trusting a browser. The same seed tells the same journey, however busy
 * the machine is that runs it (test-still.ts).
 */

import { encodeBase64Url, humanFingerprint } from '@lem/runtime/lem-protocol.js';
import { vi } from 'vitest';
import type { LockResult } from '@/api/signaling';
import type { MachineSummary } from '@/api/types';
import { ASK_MS } from '@/lock/ask';
import type { LockKeeper } from '@/lock/core';
import { LockStop, type Change, type Passkeys } from '@/lock/keeper';
import { createdPasskey } from '@/lock/passkey';
import { forgetPasses } from '@/lock/store';
import type { BrowserTrust } from '@/lock/trust';
import {
  FakeAuthenticator,
  FakeControlPlane,
  FakeTrust,
  LockedMachine,
  lockPage,
  memoryStorage,
  MemoryLockStore,
  MemoryNamesStore,
  WebLocks,
} from './test-lock';
import { dice, quiet, stirred, Told } from './test-still';

const b64 = encodeBase64Url;
const STEPS = 16;
const ACCOUNT = 'u_1';
const ADDED = 'mch_4';
const HOUR = 60 * 60;

export async function journey(seed: number): Promise<string[]> {
  const { roll, pick } = dice(seed);
  const isOfTrust = seed % 3 === 0;
  const told = new Told();
  let now = 1_800_000_000;
  const ids = ['mch_1', 'mch_2', 'mch_3'];
  const meet = async (id: string) => {
    const m = await LockedMachine.make(id);
    const take = m.take.bind(m);
    m.take = (t) => {
      told.say('is given', id, t);
      return take(t);
    };
    return m;
  };
  const cp = new FakeControlPlane(await Promise.all(ids.map(meet)), () => now);
  const machine = (id: string) => cp.machines.get(id) as LockedMachine;
  if (roll() < 0.25) machine(pick(ids)).old = true;
  let lossy = 0;

  // Each request on its way out, and each answer on its way back.
  const held: { at: string; go: () => void }[] = [];
  const hold = (at: string) =>
    new Promise<void>((go) => {
      stirred();
      held.push({ at, go });
    });
  const create = cp.api.createLock.bind(cp.api);
  cp.api.createLock = async (q) => {
    await hold(`${q.machine_id} asked`);
    told.say(q.request.length > 92 ? 'hands' : 'asks', q.machine_id);
    return create(q);
  };
  cp.relay = async (m: LockResult) => {
    await hold(`${m.machine_id} told`);
    return roll() < lossy ? [] : [m];
  };
  const late = new Set<() => void>();
  const timers = {
    set: (fn: () => void, ms: number) => {
      if (ms === ASK_MS) late.add(fn);
      return fn;
    },
    clear: (fn: unknown) => void late.delete(fn as () => void),
  };

  /** Until nothing is on its way: one at a time arrives, and once none is left the time to answer is over. */
  const settle = async () => {
    for (;;) {
      await quiet();
      if (held.length > 0) {
        held.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
        const [next] = held.splice(Math.floor(roll() * held.length), 1);
        next?.go();
      } else if (late.size > 0) {
        const over = [...late];
        late.clear();
        for (const fn of over) fn();
      } else return;
    }
  };

  const gone = new Set<string>();
  const browser = () => {
    const [storage, locks] = [memoryStorage(), { locks: new WebLocks() }];
    const [store, names] = [new MemoryLockStore(), new MemoryNamesStore()];
    const here = () => {
      vi.stubGlobal('localStorage', storage);
      vi.stubGlobal('navigator', locks);
    };
    const open = (trust = new FakeTrust()) => {
      here();
      return lockPage(cp, {
        store,
        trust,
        names,
        timers,
        clock: () => now,
        gone: (id) => {
          gone.add(b64(id));
          told.say('gone', id);
        },
        old: (id) => told.say('old', id),
      });
    };
    const kept = async () => {
      told.say('keeps', await store.chain(ACCOUNT), await store.ended(ACCOUNT), await store.pending(ACCOUNT));
      told.say('knows', await store.machines(ACCOUNT), (await store.me(ACCOUNT))?.pass);
      told.say('notes', Object.entries(storage));
      const me = isOfTrust ? await store.me(ACCOUNT) : null;
      if (me !== null) told.say('its sign-in', me.session, me.outs);
    };
    return { here, open, kept, store };
  };
  const [mine, elsewhere] = [browser(), browser()];
  const tabs = [mine, mine, elsewhere].map((b) => {
    const trust = new FakeTrust();
    return { b, trust, page: b.open(trust) };
  });
  type Tab = (typeof tabs)[number];

  const phone = new FakeAuthenticator();
  let signIns = 1;
  // Only this tab is told. The others go by what it noted, and by the pass it deleted.
  const trusts = (tab: Tab, session = tab.trust.now().session) => {
    const is: BrowserTrust['is'] = pick(['trusted', 'short']);
    told.say(is, session, `in ${tabs.indexOf(tab)}`);
    tab.trust.say({ is, session, asked: now * 1000, endsAt: now + pick([2 * HOUR, 12 * HOUR]) });
  };
  // The person signs out, here or in another tab, while the passkey dialog is up.
  const inHand = (tab: Tab): Passkeys => ({
    create: phone.create,
    touch: async (o) => {
      if (roll() < 0.05) {
        told.say('signs out meanwhile');
        await forgetPasses(tab.b.store);
      }
      if (isOfTrust && roll() < 0.15) trusts(tab);
      return phone.touch(o);
    },
  });
  const made: { id: Uint8Array; tab: Tab }[] = [];
  const hidden = new Map<string, LockedMachine>();
  const list = (): MachineSummary[] =>
    ids
      .filter(() => roll() < 0.9)
      .map(
        (machine_id) =>
          ({
            machine_id,
            online: roll() < 0.85,
            status: roll() < 0.06 ? 'revoked' : 'active',
          }) as unknown as MachineSummary,
      );

  const act = async (tab: Tab, what: string, run: (page: LockKeeper) => unknown) => {
    tab.b.here();
    let end: unknown = 'still';
    const p = (async () => run(tab.page))();
    p.then(
      (v) => (end = v ?? 'done'),
      (e: unknown) => (end = e instanceof LockStop ? `stop ${e.what}` : String(e)),
    );
    await settle();
    told.say(`${what} in ${tabs.indexOf(tab)}`, end);
    told.say('view', tab.page.view);
    await tab.b.kept();
    for (const m of cp.machines.values())
      told.say('machine', m.id, m.state, m.chain?.state.seq, m.chain?.heads.at(-1), m.namesKey !== null);
  };
  const change = (tab: Tab, what: string, c: Change) =>
    act(tab, what, (page) => page.change(c, inHand(tab), list()));

  const add = async (tab: Tab) => {
    if (tab.page.view.state !== 'open') return;
    const next = createdPasskey(await new FakeAuthenticator().create(tab.page.newPasskey('Lem')), now);
    await act(tab, 'made', (page) => page.made(next.credentialId, true));
    await change(tab, 'add', { add: next, name: roll() < 0.6 ? `Passkey ${made.length}` : '' });
    if (roll() < 0.8) {
      made.push({ id: next.credentialId, tab });
      if (roll() < 0.7) await act(tab, 'leave', (page) => page.leave(next.credentialId));
    }
  };
  const join = async (tab: Tab) => {
    tab.b.here();
    if (cp.machines.has(ADDED) || tab.page.view.state !== 'open') return;
    const at = tab.page.forNew();
    if (at === null) return;
    const m = await meet(ADDED);
    await m.join(at.id, at.head);
    cp.machines.set(ADDED, m);
    ids.push(ADDED);
    await act(tab, 'added', (page) => page.added(ADDED, m.machineKey, 1));
  };
  const swap = async () => {
    const id = pick(ids);
    const own = hidden.get(id);
    if (own === undefined) hidden.set(id, machine(id));
    else hidden.delete(id);
    cp.machines.set(id, own ?? (await meet(id)));
    told.say(own ? 'its own key again' : 'another key', id);
  };
  const signOut = async (tab: Tab) => {
    tab.b.here();
    await forgetPasses(tab.b.store);
    for (const t of tabs.filter(({ b }) => b === tab.b)) {
      t.page.close();
      await settle();
      t.page = t.b.open(t.trust);
    }
    await act(tab, 'signed out', () => null);
  };
  const byHand = async () => {
    const m = machine(pick(ids));
    await m.unlock();
    told.say('off by hand', m.id);
  };
  // What was made here and left opens nothing, wherever it was called gone.
  const check = () => {
    for (const m of [...cp.machines.values(), ...hidden.values()])
      for (const { credentialId } of m.state === 'on' ? (m.chain?.state.passkeys ?? []) : [])
        if (made.some((p) => b64(p.id) === b64(credentialId)) && gone.has(b64(credentialId)))
          throw new Error(`journey ${seed}: a passkey was called gone that opens ${m.id}`);
  };

  const renew = { rename: phone.credentialId, name: '' };
  const steps: [weight: number, (tab: Tab) => unknown][] = [
    [12, (t) => act(t, 'look', (page) => page.look(list(), roll() < 0.2))],
    [12, (t) => act(t, 'list', (page) => page.online(list()))],
    [9, (t) => act(t, 'unlock', (page) => page.unlock(inHand(t)))],
    [8, add],
    [6, (t) => change(t, 'rename', { ...renew, name: `Phone ${Math.floor(roll() * 9)}` })],
    [5, (t) => change(t, 'sign out others', { signOut: true })],
    [3, (t) => change(t, 'off', { off: true })],
    [
      5,
      (t) =>
        act(t, 'turn on', async (page) => {
          const all = list();
          const done = await page.turnOn(inHand(t), 'Lem', all, (again) => again('Phone'));
          page.leaveNew();
          return done;
        }),
    ],
    [
      5,
      async (t) => {
        const p = made.pop();
        if (p !== undefined) await change(t, 'remove', { remove: p.id });
      },
    ],
    [4, (t) => act(t, 'heed', (page) => page.heed(pick(ids), 'pass_required'))],
    [3, (t) => act(t, 'lock machine', (page) => page.lockMachine(pick(ids)))],
    [
      3,
      (t) => {
        const id = pick(ids);
        return act(t, 'trust', async (page) =>
          page.trust(id, await humanFingerprint(machine(id).machineKey)),
        );
      },
    ],
    [3, (t) => act(t, 'forget', (page) => page.forget(pick(ids)))],
    [4, join],
    [4, swap],
    [3, byHand],
    [2, signOut],
    [
      5,
      async (t) => {
        t.page.close();
        await settle();
        t.page = t.b.open(t.trust);
        await act(t, 'opened anew', () => null);
      },
    ],
    [
      5,
      async (t) => {
        t.b.here();
        t.b.store.wrote();
        await act(t, 'news of another tab', () => null);
      },
    ],
    [
      6,
      () => {
        now += pick([40, 4000, 9000, 31 * 24 * 60 * 60]);
        told.say('time', now);
      },
    ],
    [
      4,
      () => {
        lossy = lossy > 0 ? 0 : 0.3;
        told.say('lossy', lossy);
      },
    ],
  ];
  if (isOfTrust)
    steps.push(
      [14, (t) => act(t, 'trust or not', () => trusts(t))],
      [
        6,
        async (t) => {
          t.page.close();
          await settle();
          trusts(t, `sd_${++signIns}`);
          t.page = t.b.open(t.trust);
          await act(t, 'signed in anew', () => null);
        },
      ],
    );
  const all = steps.reduce((n, [weight]) => n + weight, 0);
  const [first] = tabs;
  if (first === undefined) return [];
  if (roll() < 0.8)
    await act(first, 'turn on', async (page) => {
      const done = await page.turnOn(phone, 'Lem', list(), (again) => again(roll() < 0.5 ? 'Phone' : ''));
      page.leaveNew();
      return done;
    });
  for (let n = 0; n < STEPS; n++) {
    let at = roll() * all;
    const [, step] = steps.find(([weight]) => (at -= weight) < 0) ?? [];
    await step?.(pick(tabs));
    check();
  }
  for (const { b, page } of tabs) {
    b.here();
    page.close();
    await settle();
  }
  check();
  return told.lines;
}
