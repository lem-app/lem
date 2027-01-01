// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What this browser keeps of Lock, in this origin's IndexedDB. A chain is only ever made longer and a
// machine's key only ever replaced by a later one: both rules are here, in one transaction with the
// write, so that no tab and no order of messages gets round them.
//
// Without Lock nothing is here, and nothing is opened: a flag in localStorage says whether to look.
// It also keeps a database that was lost or does not open from reading as "no Lock".

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { same } from './codec';
import type { History } from './chain';
import { keysFrom, mustWrite, read, write } from './local';
import { forgetMade } from './made';
import { decodeSigned } from './passkey';
import { decodeRoster } from './roster';
import { passIn, type Passkey } from './statements';
import { forgetTransports } from './transports';

// This browser's own key, which nothing can export, and the pass that names it.
export interface Me {
  key: CryptoKey;
  browserKey: Uint8Array;
  pass: Uint8Array;
  // How many sign-outs came before it. After the next one it counts for nothing, deleted or not.
  outs: string;
  // The one sign-in it is good in. Without: any of this account's in a browser the person trusts.
  session?: string | null;
}

export interface KeptChain extends History {
  account: string;
  lockId: Uint8Array;
}

// What this browser knows of a machine.
export interface KnownMachine {
  account: string;
  machineId: string;
  // Its pin: the key this browser holds the machine to, whatever it is told.
  machineKey: Uint8Array;
  keyVersion: number;
  // What its last report said: the key to seal to, and whether Lock is on there. No lock key: it has not
  // been asked yet.
  lockKey: Uint8Array | null;
  state: 'off' | 'on' | 'joining' | 'unreadable' | 'unwritable';
  // The lock it has, or had when it was last seen with one.
  lockId: Uint8Array | null;
  // The head it signed for, and so what it accepts. Null: it has no lock.
  head: Uint8Array | null;
  // Where that is on a branch of its own: the passkeys of the state it signed for, and the first head of the
  // branch, that of state number at.
  branch?: { passkeys: readonly Passkey[]; at: number; head: Uint8Array };
  // When that report came, in Unix seconds.
  at: number;
  // The newest version of Lock's statements it reads, by the same report. None: it is from before names.
  reads?: number;
  // It has the names key of its lock.
  named?: boolean;
  // The person added this machine here, locked it or compared its code, so what the lock's passkeys are called
  // may go to it. Any other machine is one that the control plane named.
  vouched?: boolean;
  // The ID of the names key under which this browser gave the lock its first name, with this machine in the
  // person's list. It may have that key and no other: another browser's first name may be taken instead.
  begun?: Uint8Array;
  // Its list of the machines in the network, as it last signed for one: seq 0 for none. Absent where it never
  // did, which is not to say that it has none.
  roster?: { seq: number; head: Uint8Array | null };
}

// The newest list of the machines in the network that this browser has seen signed. One of an epoch that is
// over names whom the owner had in it.
export interface KeptRoster {
  lockId: Uint8Array;
  epoch: Uint8Array;
  seq: number;
  signed: Uint8Array;
  // Those that an earlier list named and this one does not.
  dropped: readonly string[];
}

type Kept = Pick<KeptChain, 'lockId' | 'changes'>;

export interface LockStore {
  chain(account: string): Promise<KeptChain | null>;
  // A Change this browser signed that no machine has shown it took.
  pending(account: string): Promise<Uint8Array | null>;
  me(account: string): Promise<Me | null>;
  machines(account: string): Promise<KnownMachine[]>;
  // Of every account that signed in here: the control plane says who this page's user is, and could
  // name another to get past what is known of a machine.
  anyones(machineId: string): Promise<KnownMachine[]>;
  // The locks that others took the place of. A machine that was off meanwhile still needs their last
  // Change, and none of them is ever put back.
  ended(account: string): Promise<KeptChain[]>;
  // Another lock in place of the one kept, which joins the ended ones. Only for a lock that this
  // browser has just made, or that the person's passkey has just named, and only over the lock the page
  // knew of: another tab may have made or joined one meanwhile. Gives back what is kept now.
  replaceChain(c: KeptChain, over: Uint8Array | null): Promise<KeptChain>;
  dropMachine(account: string, machineId: string): Promise<void>;
  // Calls when another page of this browser has written here. Every write below tells the other pages once
  // it is on the disk. The flag beside the database tells nobody: a page that needs it reads it.
  watch(fn: () => void): () => void;
  // These two give back what is kept now, which is not always what was asked for. me: the pass that came with
  // the history and holds on it, kept in one transaction with it and only where the history kept is that very
  // one, so that no tab finds the one without the other. A later pass for the same state stays.
  keepChain(c: KeptChain, me?: Me): Promise<KeptChain>;
  keepMachine(m: KnownMachine): Promise<KnownMachine>;
  // One at a time: 'other' where another tab's is still on its way. on: the history it was made on. 'over'
  // where the one kept has gone on since: another tab may have moved it during the touch, and no machine
  // would take the Change. Looked at in one transaction with the write.
  keepPending(account: string, change: Uint8Array, on: Kept): Promise<'kept' | 'other' | 'over'>;
  // Only the one that was settled. What is over stays so, so this needs no look at the history.
  dropPending(account: string, change: Uint8Array): Promise<void>;
  // Not where the history kept is another than on: a tab that took it further kept the pass that goes with it,
  // and this one is over. Looked at in one transaction with the write.
  keepMe(account: string, me: Me, on: Kept): Promise<boolean>;
  roster(account: string): Promise<KeptRoster | null>;
  // Gives back what is kept now: a list with a higher number of the same epoch stays, and so does the first
  // of two with one number. Null where the history kept is another than on, under which it was checked.
  keepRoster(account: string, r: KeptRoster, on: Kept): Promise<KeptRoster | null>;
  // Every account's key and pass. Chains and pins stay: they are no secret and let nobody in, and
  // without them the next sign-in here would believe whatever lock it is shown. So does a pending
  // Change: it counts by its passkey and not by who hands it over, and somebody who removed a stolen
  // passkey and signed out believes it gone.
  forgetMe(): Promise<void>;
  // Only this very one: another page may have put a good one there.
  dropMe(account: string, me: Me): Promise<void>;
  // Everything of this account. A Change that no machine has shown it took stays, with its history and the
  // machines' keys, or a removed passkey could go on working unseen. True where one did.
  forget(account: string): Promise<boolean>;
}

export const sameHistory = (a: Kept | null, b: Kept): boolean =>
  a !== null &&
  same(a.lockId, b.lockId) &&
  a.changes.length === b.changes.length &&
  a.changes.every((c, i) => same(c, b.changes[i] ?? new Uint8Array()));

export function longer(kept: KeptChain | null, next: KeptChain): KeptChain {
  if (kept === null) return next;
  if (!same(kept.lockId, next.lockId)) return kept;
  const follows =
    next.changes.length > kept.changes.length &&
    kept.changes.every((c, i) => same(c, next.changes[i] ?? new Uint8Array()));
  return follows ? next : kept;
}

// Another tab had a touch since, on the state that this pass is for.
export function outdone(kept: Me | null, me: Me): boolean {
  if (kept === null || kept.outs !== me.outs) return false;
  const pass = (m: Me) => passIn(decodeSigned(m.pass).statement);
  try {
    const [a, b] = [pass(kept), pass(me)];
    return same(a.lockId, b.lockId) && same(a.epoch, b.epoch) && a.issuedAt > b.issuedAt;
  } catch {
    // What cannot be read opens nothing.
    return false;
  }
}

export function replaced(kept: KeptChain | null, next: KeptChain, over: Uint8Array | null): KeptChain {
  if (kept === null) return next;
  if (same(kept.lockId, next.lockId)) return longer(kept, next);
  return over !== null && same(kept.lockId, over) ? next : kept;
}

export function later(kept: KnownMachine | null, next: KnownMachine): KnownMachine {
  if (kept === null || next.keyVersion > kept.keyVersion) return next;
  if (next.keyVersion !== kept.keyVersion || !same(next.machineKey, kept.machineKey)) return kept;
  const vouched = kept.vouched && !next.vouched;
  const begun = next.begun === undefined ? kept.begun : undefined;
  if (!vouched && begun === undefined) return next;
  return { ...next, ...(vouched && { vouched }), ...(begun && { begun }) };
}

export const newer = (kept: KeptRoster | null, next: KeptRoster): KeptRoster =>
  kept !== null && same(kept.lockId, next.lockId) && same(kept.epoch, next.epoch) && kept.seq >= next.seq
    ? kept
    : kept !== null && same(kept.lockId, next.lockId)
      ? { ...next, dropped: droppedBy(kept, next) }
      : next;

const listIn = (r: KeptRoster): string[] =>
  decodeRoster(decodeSigned(r.signed).statement).machines.map((m) => m.id);

function droppedBy(kept: KeptRoster, next: KeptRoster): string[] {
  const there = new Set(listIn(next));
  return [...new Set([...kept.dropped, ...listIn(kept)])].filter((id) => !there.has(id));
}

const MAX_ENDED = 8;

export const putAway = (ended: readonly KeptChain[], old: KeptChain): KeptChain[] =>
  [...ended.filter((c) => !same(c.lockId, old.lockId)), old].slice(-MAX_ENDED);

const DB = 'lem-lock';
const CHAINS = 'chains';
const ENDED = 'ended';
const PENDING = 'pending';
const ME = 'me';
const MACHINES = 'machines';

// Beside the account's chain: a store of its own would take a new version of the database, which a page of an
// earlier release could not open any more.
const rosterOf = (account: string): IDBValidKey => [account, 'roster'];

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB request failed'));
  });
}

const CHANNEL = 'lem-lock';

// For what goes to a machine next: it is on the disk by then.
const STRICT = { durability: 'strict' } as const;

export class IdbLockStore implements LockStore {
  // Made with the first watcher, and hears every page but this one.
  private channel: BroadcastChannel | null = null;

  watch(fn: () => void): () => void {
    if (typeof BroadcastChannel === 'undefined') return () => {};
    const c = (this.channel ??= new BroadcastChannel(CHANNEL));
    c.addEventListener('message', fn);
    return () => {
      c.removeEventListener('message', fn);
      c.close();
      if (this.channel === c) this.channel = null;
    };
  }

  private wrote(): void {
    if (typeof BroadcastChannel === 'undefined') return;
    const c = this.channel ?? new BroadcastChannel(CHANNEL);
    c.postMessage(null);
    if (c !== this.channel) c.close();
  }

  private open(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => {
        for (const s of [CHAINS, ENDED, PENDING, ME, MACHINES]) r.result.createObjectStore(s);
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error ?? new Error('lem-lock did not open'));
      r.onblocked = () => reject(new Error('lem-lock is blocked'));
    });
  }

  private run<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => Promise<T>): Promise<T> {
    return this.runAll([store], mode, (tx) => fn(tx.objectStore(store)));
  }

  private async runAll<T>(
    stores: string[],
    mode: IDBTransactionMode,
    fn: (tx: IDBTransaction) => Promise<T>,
    how?: IDBTransactionOptions,
  ): Promise<T> {
    const db = await this.open();
    try {
      const tx = db.transaction(stores, mode, how);
      const done = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
      });
      // All of it or nothing, also where it fails between two requests.
      const work = fn(tx).catch((e: unknown) => {
        try {
          tx.abort();
        } catch {
          // Aborted already, by the request that failed.
        }
        throw e;
      });
      const [out] = await Promise.all([work, done]);
      if (mode === 'readwrite') this.wrote();
      return out;
    } finally {
      db.close();
    }
  }

  private get<T>(store: string, key: IDBValidKey): Promise<T | null> {
    return this.run(store, 'readonly', async (s) => ((await request(s.get(key))) as T | undefined) ?? null);
  }

  private put<T>(store: string, key: IDBValidKey, merge: (kept: T | null) => T): Promise<T> {
    return this.run(store, 'readwrite', async (s) => {
      const next = merge(((await request(s.get(key))) as T | undefined) ?? null);
      await request(s.put(next, key));
      return next;
    });
  }

  chain = (account: string) => this.get<KeptChain>(CHAINS, account);
  pending = (account: string) => this.get<Uint8Array>(PENDING, account);
  me = (account: string) => this.get<Me>(ME, account);
  keepMachine = (m: KnownMachine) =>
    this.put<KnownMachine>(MACHINES, [m.account, m.machineId], (kept) => later(kept, m));

  dropMachine = (account: string, id: string) =>
    this.run(MACHINES, 'readwrite', async (s) => void (await request(s.delete([account, id]))));

  machines(account: string): Promise<KnownMachine[]> {
    return this.run(MACHINES, 'readonly', async (s) =>
      ((await request(s.getAll())) as KnownMachine[]).filter((m) => m.account === account),
    );
  }

  anyones(id: string): Promise<KnownMachine[]> {
    return this.run(MACHINES, 'readonly', async (s) =>
      ((await request(s.getAll())) as KnownMachine[]).filter((m) => m.machineId === id),
    );
  }

  ended = async (account: string) => (await this.get<KeptChain[]>(ENDED, account)) ?? [];

  replaceChain(next: KeptChain, over: Uint8Array | null): Promise<KeptChain> {
    return this.runAll(
      [CHAINS, ENDED, PENDING],
      'readwrite',
      async (tx) => {
        const old = (await request(tx.objectStore(CHAINS).get(next.account))) as KeptChain | undefined;
        const c = replaced(old ?? null, next, over);
        if (c === old) return c;
        if (old !== undefined && !same(old.lockId, c.lockId)) {
          const ended = (await request(tx.objectStore(ENDED).get(c.account))) as KeptChain[] | undefined;
          await request(tx.objectStore(ENDED).put(putAway(ended ?? [], old), c.account));
        }
        await request(tx.objectStore(PENDING).delete(c.account));
        await request(tx.objectStore(CHAINS).put(c, c.account));
        return c;
      },
      STRICT,
    );
  }

  keepPending(account: string, change: Uint8Array, on: Kept): Promise<'kept' | 'other' | 'over'> {
    return this.runAll(
      [CHAINS, PENDING],
      'readwrite',
      async (tx) => {
        const chain = (await request(tx.objectStore(CHAINS).get(account))) as KeptChain | undefined;
        if (!sameHistory(chain ?? null, on)) return 'over';
        const s = tx.objectStore(PENDING);
        const kept = (await request(s.get(account))) as Uint8Array | undefined;
        if (kept !== undefined) return same(kept, change) ? 'kept' : 'other';
        await request(s.put(change, account));
        return 'kept';
      },
      STRICT,
    );
  }

  async dropPending(account: string, change: Uint8Array): Promise<void> {
    await this.run(PENDING, 'readwrite', async (s) => {
      const kept = (await request(s.get(account))) as Uint8Array | undefined;
      if (kept !== undefined && same(kept, change)) await request(s.delete(account));
    });
  }

  keepChain(c: KeptChain, me?: Me): Promise<KeptChain> {
    return this.runAll([CHAINS, ME], 'readwrite', async (tx) => {
      const chains = tx.objectStore(CHAINS);
      const next = longer(((await request(chains.get(c.account))) as KeptChain | undefined) ?? null, c);
      await request(chains.put(next, c.account));
      if (me !== undefined && sameHistory(next, c)) {
        const mes = tx.objectStore(ME);
        const kept = ((await request(mes.get(c.account))) as Me | undefined) ?? null;
        if (!outdone(kept, me)) await request(mes.put(me, c.account));
      }
      return next;
    });
  }

  keepMe(account: string, me: Me, on: Kept): Promise<boolean> {
    return this.runAll([CHAINS, ME], 'readwrite', async (tx) => {
      const chain = (await request(tx.objectStore(CHAINS).get(account))) as KeptChain | undefined;
      if (!sameHistory(chain ?? null, on)) return false;
      await request(tx.objectStore(ME).put(me, account));
      return true;
    });
  }

  roster = (account: string) => this.get<KeptRoster>(CHAINS, rosterOf(account));

  keepRoster(account: string, r: KeptRoster, on: Kept): Promise<KeptRoster | null> {
    return this.runAll(
      [CHAINS],
      'readwrite',
      async (tx) => {
        const s = tx.objectStore(CHAINS);
        const chain = (await request(s.get(account))) as KeptChain | undefined;
        if (!sameHistory(chain ?? null, on)) return null;
        const kept = (await request(s.get(rosterOf(account)))) as KeptRoster | undefined;
        const next = newer(kept ?? null, r);
        await request(s.put(next, rosterOf(account)));
        return next;
      },
      STRICT,
    );
  }

  async forgetMe(): Promise<void> {
    await this.run(ME, 'readwrite', (s) => request(s.clear()));
  }

  async dropMe(account: string, me: Me): Promise<void> {
    await this.run(ME, 'readwrite', async (s) => {
      const kept = (await request(s.get(account))) as Me | undefined;
      if (kept !== undefined && same(kept.pass, me.pass)) await request(s.delete(account));
    });
  }

  forget(account: string): Promise<boolean> {
    return this.runAll([CHAINS, ENDED, PENDING, ME, MACHINES], 'readwrite', async (tx) => {
      for (const s of [ME, ENDED]) await request(tx.objectStore(s).delete(account));
      await request(tx.objectStore(CHAINS).delete(rosterOf(account)));
      if ((await request(tx.objectStore(PENDING).get(account))) !== undefined) return true;
      await request(tx.objectStore(CHAINS).delete(account));
      const machines = tx.objectStore(MACHINES);
      for (const m of (await request(machines.getAll())) as KnownMachine[])
        if (m.account === account) await request(machines.delete([account, m.machineId]));
      return false;
    });
  }
}

// Beside the database, and readable at once: what is known of each account's lock.
const FLAG = 'lem.lock.v1:';
// It is in force; it is over and its chain is kept; or none, and the person said that this other account
// is meant.
export type Flag = 'on' | 'over' | 'accepted';

export function flagOf(account: string): Flag | null {
  return read<Flag | null>(FLAG + account, null, (v) =>
    v === null || v === 'over' || v === 'accepted' ? v : 'on',
  );
}

export function setFlag(account: string, f: Flag | null): void {
  if (f === null || flagOf(account) !== f) mustWrite(FLAG + account, f);
}

function flags(): [account: string, Flag | null][] {
  return keysFrom(FLAG)
    .map((k) => k.slice(FLAG.length))
    .map((account) => [account, flagOf(account)]);
}

export const knewLock = (account: string): boolean => ['on', 'over'].includes(flagOf(account) ?? '');
// Whether any account has, this one or not.
export const knewAny = (): boolean => flags().some(([account]) => knewLock(account));
// Whether a lock of another account is in force.
export const knowsOther = (account: string): boolean => flags().some(([a, f]) => a !== account && f === 'on');

const OFF_AT = 'lem.lock-off.v1:';

// When this browser turned a lock off, in Unix seconds. No signed statement has that time, so a browser that
// only learned of it does not know it.
export function keepOffAt(lockId: Uint8Array, at: number): void {
  // Where that fails the date is left out.
  write(OFF_AT + encodeBase64Url(lockId), String(at));
}

export function offAt(lockId: Uint8Array): number | null {
  return read(OFF_AT + encodeBase64Url(lockId), null, (at) => Number(at) || null);
}

// The passkeys Lem offers to add. here: one on this device, after another device's opened the lock. second:
// one beside the lock's only passkey, where that cannot sync.
export type Offer = 'here' | 'second';

const offerKey = (account: string, o: Offer): string => `lem.lock-offer.v1:${o}:${account}`;

// Whether the person has answered it, for this lock in this browser.
export function hasAnswered(account: string, o: Offer, lockId: Uint8Array): boolean {
  return read(offerKey(account, o), true, (id) => id === encodeBase64Url(lockId));
}

export function keepAnswer(account: string, o: Offer, lockId: Uint8Array): void {
  // Where that fails it is asked again on another visit.
  write(offerKey(account, o), encodeBase64Url(lockId));
}

// What forget() leaves goes on being known. True where it left nothing.
export async function forgetLock(account: string, store: LockStore): Promise<boolean> {
  let all = true;
  if (flagOf(account) !== null) {
    const kept = [await store.chain(account), ...(await store.ended(account))];
    all = !(await store.forget(account));
    if (all) {
      setFlag(account, null);
      for (const c of kept) if (c !== null) mustWrite(OFF_AT + encodeBase64Url(c.lockId), null);
    }
  }
  for (const o of ['here', 'second'] as const) mustWrite(offerKey(account, o), null);
  forgetMade(account);
  forgetTransports();
  return all;
}

const OUTS = 'lem.lock-outs.v1';

// Counts the sign-outs here: a touch that was under way in another page must not put a pass back.
export function signOuts(): string {
  return read(OUTS, '0', (outs) => outs ?? '0');
}

// Sign-out: this browser then needs a touch again. Counted first, for deleting may fail.
export async function forgetPasses(store?: LockStore): Promise<void> {
  // Where that fails there is no storage, and so no pass in it either.
  write(OUTS, String((Number(signOuts()) || 0) + 1));
  if (knewAny()) await (store ?? new IdbLockStore()).forgetMe();
}
