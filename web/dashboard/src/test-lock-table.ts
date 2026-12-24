// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/**
 * Every situation of one machine: what this browser holds, what it kept of the machine, what the machine
 * answers and what the control plane says of it; and seeded ones of two or three machines. Each is told as all
 * that a page shows and asks in it. Not whether that is right: whether it is what it was (scripts/lock-same.sh).
 */

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { vi } from 'vitest';
import type { LockReport, MachineSummary } from '@/api/types';
import { lockBrief, lockRows, lockTitle, offTitle, rowText, standingText } from '@/components/lock/standing';
import { lockShown } from '@/lib/settings-pages';
import type { Answer, Hand } from '@/lock/ask';
import { edited, extend, loadChain, openChain, type Chain } from '@/lock/chain';
import { LockStop } from '@/lock/keeper';
import { noteMade } from '@/lock/made';
import { createdPasskey, getOptions, signedStatement } from '@/lock/passkey';
import { MAX_LIFE } from '@/lock/state';
import { challenge, encodeChangeWithPass } from '@/lock/statements';
import { setFlag, type KeptChain, type KnownMachine, type Me } from '@/lock/store';
import {
  FakeAuthenticator,
  FakeControlPlane,
  LockedMachine,
  lockPage,
  makeLock,
  memoryStorage,
  MemoryLockStore,
  MemoryNamesStore,
  WebLocks,
} from './test-lock';
import { dice, quiet, Told } from './test-still';

const b64 = encodeBase64Url;
const NOW = 1_800_000_000;
const EARLIER = NOW - 9000;
const ACCOUNT = 'u_1';

const BROWSERS = [
  'nothing',
  'mislaid',
  'flag over',
  'open',
  'locked',
  'pending',
  'ended',
  'from before names',
  'no names key',
  'left a passkey there',
  'left a passkey nowhere',
] as const;
const STANDS = [
  'on',
  'behind',
  'fork',
  'split',
  'other',
  'old',
  'joining',
  'unreadable',
  'unwritable',
  'off',
] as const;
const KEPT = ['none', 'fresh', ...STANDS, 'off, was ours'] as const;
// Under its own key; under another; and once, then silent.
const ANSWERS = ['silent', 'outdated', ...STANDS.flatMap((s) => [s, `${s}!`, `${s}~`] as const)] as const;
const LISTED = ['online', 'offline', 'unlisted'] as const;

type Stands = (typeof STANDS)[number];
interface Machine {
  kept: (typeof KEPT)[number];
  answers: (typeof ANSWERS)[number];
  listed: (typeof LISTED)[number];
}
interface Situation {
  browser: (typeof BROWSERS)[number];
  machines: Machine[];
  /** The page was given a list. */
  list: boolean;
}

/** What askLock() gives, in a situation. */
export type Answers = (id: string, from: number, hand?: Hand) => Answer | 'outdated' | null;

const there = <T>(x: T | null | undefined): T => {
  if (x == null) throw new Error('the table has no such thing');
  return x;
};
const listed = (id: string, online = true) =>
  ({ machine_id: id, alias: `name of ${id}`, online, status: 'active' }) as unknown as MachineSummary;

interface Made {
  kept: KeptChain;
  chain: Chain;
  me: Me;
  pin: KnownMachine;
  names: MemoryNamesStore;
  pending: Uint8Array;
  /** With another Change in the place of its last. */
  side: Chain;
}

/** A lock with a passkey added and removed again, which its one machine has. */
async function made({ over = false, nameless = false } = {}): Promise<Made> {
  vi.stubGlobal('localStorage', memoryStorage());
  const machine = await LockedMachine.make('mch_0');
  const cp = new FakeControlPlane([machine], () => NOW);
  const [store, names] = [new MemoryLockStore(), new MemoryNamesStore()];
  const page = lockPage(cp, { store, names, clock: () => NOW });
  const list = [listed('mch_0')];
  let phone = new FakeAuthenticator();
  if (nameless) {
    const lock = await makeLock({ now: NOW });
    machine.old = true;
    await machine.lock(lock.lockId, lock.history);
    ({ phone } = lock);
    await page.look(list);
    await page.unlock(phone);
    await page.look(list);
  } else await page.turnOn(phone, 'Lem', list, (again) => again());
  page.leaveNew();
  const second = createdPasskey(await new FakeAuthenticator().create(page.newPasskey('Lem')), NOW);
  await page.change({ add: second, name: '' }, phone, list);
  await page.change({ remove: second.credentialId }, phone, list);
  if (over) await page.change({ off: true }, phone, list);
  await quiet();
  const [kept, me] = [there(await store.chain(ACCOUNT)), there(await store.me(ACCOUNT))];
  const pin = there(await store.machine(ACCOUNT, 'mch_0'));
  if (!over) {
    cp.drop = (q) => q.request.length > 92;
    await page.change({ signOut: true }, phone, list);
  }
  page.close();
  await quiet();
  const pending = (await store.pending(ACCOUNT)) ?? new Uint8Array();
  const chain = await openChain(kept.lockId, kept);
  if (chain.heads.length !== (over ? 4 : 3)) throw new Error('the lock of the table was not made');
  const before = await loadChain(kept.lockId, { ...kept, changes: kept.changes.slice(0, 1) });
  const next = await edited(before.state, { signOut: true });
  // Not newChange(), which the two commits that are compared need not call alike.
  const statement = encodeChangeWithPass(next, {
    lockId: kept.lockId,
    accountId: ACCOUNT,
    browserKey: me.browserKey,
    issuedAt: NOW,
    notAfter: NOW + MAX_LIFE,
    epoch: next.epoch,
  });
  const by = await phone.touch(getOptions(next.rpId, await challenge(statement), next.passkeys));
  const side = await extend(before, [signedStatement(statement, by)]);
  return { kept, chain, me, pin, names, pending, side };
}

/** All situations of one machine by their names, and how one is told. */
export async function table(answerWith: (a: Answers | null) => void) {
  answerWith(null);
  vi.stubGlobal('navigator', { locks: new WebLocks() });
  const [ours, other, ended, nameless] = [
    await made(),
    await made(),
    await made({ over: true }),
    await made({ nameless: true }),
  ];
  const stranger = await LockedMachine.make('mch_0');

  function said(lock: Made, stands: Stands): Pick<KnownMachine, 'state' | 'lockId' | 'head'> {
    const { heads, state } = lock.chain;
    const at = (n: number) => ({ lockId: state.lockId, head: there(heads.at(n)) });
    switch (stands) {
      case 'behind':
        return { state: 'on', ...at(0) };
      case 'fork':
        return { state: 'on', lockId: state.lockId, head: new Uint8Array(32).fill(7) };
      case 'split':
        return { state: 'on', lockId: state.lockId, head: there(lock.side.heads.at(-1)) };
      case 'other':
        return { state: 'on', lockId: other.kept.lockId, head: there(other.chain.heads.at(-1)) };
      case 'old':
        return { state: 'on', lockId: ended.kept.lockId, head: there(ended.chain.heads[0]) };
      case 'unreadable':
      case 'off':
        return { state: stands, lockId: null, head: null };
      default:
        return { state: stands, ...at(-1) };
    }
  }

  function report(lock: Made, stands: Stands, from: number): LockReport {
    const { state, lockId, head } = said(lock, stands);
    const r: LockReport = { state, key: b64(there(ours.pin.lockKey)), shares: [] };
    if (lock !== nameless || stands !== 'behind') r.reads = 2;
    if (lockId === null || head === null) return r;
    Object.assign(r, { lock_id: b64(lockId), head: b64(head) });
    const chain = stands === 'other' ? other.chain : stands === 'split' ? lock.side : lock.chain;
    const at = chain.heads.findIndex((h) => b64(h) === r.head);
    if (at < 0 || stands === 'joining' || stands === 'old') return r;
    const changes = chain.changes.slice(Math.max(from, 1) - 1, at).map(b64);
    Object.assign(r, { seq: at + 1, changes });
    return from > 0 ? r : { ...r, first: b64(chain.first), genesis: b64(chain.genesis) };
  }

  async function tell({ browser, machines, list }: Situation): Promise<string[]> {
    const told = new Told();
    vi.stubGlobal('localStorage', memoryStorage());
    const store = new MemoryLockStore();
    const lock =
      browser === 'ended'
        ? ended
        : browser === 'from before names'
          ? nameless
          : ['nothing', 'mislaid', 'flag over', 'left a passkey nowhere'].includes(browser)
            ? null
            : ours;
    if (lock !== null) {
      if (lock !== ended) await store.replaceChain(ended.kept, null);
      await store.replaceChain(lock.kept, ended.kept.lockId);
      setFlag(ACCOUNT, lock === ended ? 'over' : 'on');
      if (browser !== 'locked') await store.keepMe(ACCOUNT, { ...lock.me, outs: '0' }, lock.kept);
      if (browser === 'pending') await store.keepPending(ACCOUNT, lock.pending, lock.kept);
    } else if (browser === 'mislaid' || browser === 'flag over')
      setFlag(ACCOUNT, browser === 'mislaid' ? 'on' : 'over');
    if (browser.startsWith('left a passkey'))
      noteMade(ACCOUNT, 'AAAAAAAAAAAAAAAAAAAAAA', {
        lockId: b64(ours.kept.lockId),
        machines: browser === 'left a passkey there' ? ['mch_0'] : [],
      });
    for (const [i, { kept }] of machines.entries()) {
      if (kept === 'none') continue;
      const { machineKey, keyVersion, lockKey } = ours.pin;
      const pin = { account: ACCOUNT, machineId: `mch_${i}`, machineKey, keyVersion, named: false };
      const none = { state: 'off', lockId: null, head: null } as const;
      const by = lock ?? ours;
      if (kept === 'fresh') await store.keepMachine({ ...pin, ...none, at: 0, lockKey: null });
      else {
        const last = kept === 'off, was ours' ? { ...none, lockId: by.kept.lockId } : said(by, kept);
        const reads = lock === nameless ? undefined : 2;
        const [passkeys, head] = [by.side.state.passkeys, there(by.side.heads[2])];
        const branch = kept === 'split' ? { passkeys, at: 2, head } : undefined;
        await store.keepMachine({ ...pin, ...last, at: EARLIER, lockKey, reads, branch });
      }
    }
    const names = browser === 'no names key' || lock === null ? new MemoryNamesStore() : lock.names;
    let looks = 0;
    answerWith((id, from, hand) => {
      told.say('asks', id, from, hand);
      const { answers } = there(machines[Number(id.slice(4))]);
      if (answers === 'outdated') return answers;
      if (answers === 'silent' || (answers.endsWith('~') && looks > 0)) return null;
      const stands = answers.replace(/[!~]$/, '') as Stands;
      const { machineKey } = answers.endsWith('!') ? stranger : ours.pin;
      return { report: report(lock ?? ours, stands, from), machineKey, keyVersion: 1 };
    });
    const page = lockPage(new FakeControlPlane([], () => NOW), {
      store,
      names,
      clock: () => NOW,
      gone: (id) => told.say('gone', id),
      old: (id) => told.say('old', id),
    });
    const summaries = machines.flatMap((m, i) =>
      m.listed === 'unlisted' ? [] : [listed(`mch_${i}`, m.listed === 'online')],
    );
    const shows = () => {
      const { view } = page;
      const rows = lockRows(view, summaries);
      const adds = () => {
        try {
          return page.forNew();
        } catch (e) {
          return e instanceof LockStop ? e.what : String(e);
        }
      };
      told.say('view', view);
      told.say('adds', adds());
      told.say('words', lockTitle(rows), lockBrief(rows), offTitle(rows), lockShown(view));
      for (const r of rows) told.say('row', r.id, standingText(r), rowText(r, view.state === 'off'));
    };
    await quiet();
    shows();
    if (list) {
      page.online(summaries);
      await quiet();
      shows();
    }
    for (const each of [false, true]) {
      const said = await page.look(summaries, each).catch((e: unknown) => String(e));
      await quiet();
      told.say(each ? 'looks at each' : 'looks', said);
      shows();
      looks++;
    }
    page.close();
    answerWith(null);
    return told.lines;
  }

  const all = new Map<string, Situation>();
  for (const browser of BROWSERS)
    for (const kept of KEPT)
      for (const answers of ANSWERS) {
        for (const l of LISTED)
          all.set(`${browser} / ${kept} / ${answers} / ${l}`, {
            browser,
            machines: [{ kept, answers, listed: l }],
            list: true,
          });
        all.set(`${browser} / ${kept} / ${answers} / no list`, {
          browser,
          machines: [{ kept, answers, listed: 'online' }],
          list: false,
        });
      }

  /** Two or three machines. */
  const some = (seed: number): Situation => {
    const { roll, pick } = dice(seed);
    const machines = Array.from({ length: roll() < 0.7 ? 2 : 3 }, () => ({
      kept: pick(KEPT),
      answers: pick(ANSWERS),
      listed: pick(LISTED),
    }));
    return { browser: pick(BROWSERS), machines, list: true };
  };

  return { all, some, tell };
}
