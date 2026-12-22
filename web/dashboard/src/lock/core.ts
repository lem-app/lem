// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The one class behind the interface in keeper.ts. Whatever is said of a machine's lock comes in through
// ask(), and judge() alone makes something of it: first whose key signed it, then the history, and only
// then what is kept, shown or handed on.

import { decodeBase64Url, encodeBase64Url, humanFingerprint, permitHash } from '@lem/runtime/lem-protocol.js';
import { TIMERS } from '@/api/operations';
import type { HostKey, LockCode, LockReport, LockTake, MachineSummary } from '@/api/types';
import { opKey } from '@/lib/ids';
import { secretRequestHash } from '@/machine/operate';
import { askLock, type Hand } from './ask';
import { sealBox } from './box';
import { compare, extend, loadChain, newLock, openChain, settle, type Chain, type OwnChain } from './chain';
import { attempt, editOf, hasPass, kindOf, madeOn, passkeysAt, passkeyViews } from './changes';
import { concat, LockError, same } from './codec';
import {
  LockStop,
  OFF,
  type Change,
  type KeeperDeps,
  type Lock,
  type LockView,
  type MachineView,
  type OperationAsk,
  type Outcome,
  type Passkeys,
  type Standing,
  type Stop,
  type Kept,
  type TurnedOn,
} from './keeper';
import { createdPasskey, createOptions, decodeSigned } from './passkey';
import {
  connectionMessage,
  operationMessage,
  secretMessage,
  signProof,
  type Binding,
  type Machine,
} from './proof';
import { MAX_LIFE, verifyPass, type State } from './state';
import { encodeFirst, type Passkey } from './statements';
import {
  flagOf,
  knewAny,
  knewLock,
  knowsOther,
  setFlag,
  signOuts,
  type KeptChain,
  type KnownMachine,
  type Me,
} from './store';
import { actionFor, NOTHING, writeHandover, type ConnectionAsk } from './tab';
import { join, newChange, newPass, sign } from './touch';
import { checkMachine, delegate, endorse, verifyEndorsement, type MachineIdentity } from './vouch';

// Passes are dated back by this, for a browser whose clock is a little fast.
const BACK_S = 5 * 60;
const MAX_TIMER_MS = 0x7fffffff;
// The Changes of one hand-over, as text. An endorsement goes beside them, and all of it is sealed and
// written as text once more: together that has to stay below what a request may be.
const MAX_PART = 32_000;
const MAX_PART_CHANGES = 64;
// No chain is longer than this many parts, whatever they are made up of.
const MAX_PARTS = 1300;
// A machine that is there and still lacks a Change is asked again no sooner, in seconds.
const AGAIN_S = 30;

// A machine's last report, put together from its parts, and the key that signed every one of them.
interface Seen {
  machineKey: Uint8Array;
  keyVersion: number;
  report: LockReport;
  // What comes after the state number it was asked from.
  changes: Uint8Array[];
  from: number;
  at: number;
}

// A passkey made for a lock that has not begun: the second touch did not come.
interface Begun {
  lock: Awaited<ReturnType<typeof newLock>>;
  passkey: Passkey;
}

type Mine = Pick<Me, 'key' | 'browserKey'>;

const NONE = new Uint8Array();
const headOf = (c: Chain): Uint8Array => c.heads.at(-1) ?? NONE;
const indexOf = (c: Chain, head: Uint8Array | null): number =>
  head === null ? -1 : c.heads.findIndex((h) => same(h, head));
const b64 = encodeBase64Url;
const keepsNot = (set: readonly Passkey[], p: Passkey) =>
  !set.some((q) => same(p.credentialId, q.credentialId));

const STOPS: Record<Exclude<Standing, 'locked'>, Stop> = {
  behind: 'behind',
  joining: 'behind',
  fork: 'fork',
  other: 'other',
  never: 'refused',
  unlocked: 'ended',
  unreadable: 'unreadable',
  unwritable: 'unwritable',
  key: 'key',
  unknown: 'silent',
};

async function browserPair(): Promise<Mine> {
  const p = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ]);
  return { key: p.privateKey, browserKey: new Uint8Array(await crypto.subtle.exportKey('raw', p.publicKey)) };
}

export class LockKeeper implements Lock {
  private snap: LockView;
  private readonly listeners = new Set<() => void>();
  private chain: OwnChain | null = null;
  private me: Me | null = null;
  // The end of this browser's pass, once it was checked under the chain it is held with.
  private until: number | null = null;
  private pending: Uint8Array | null = null;
  private lost: LockView['lost'] = null;
  // Locks that others took the place of. None is ever gone back to.
  private ended: OwnChain[] = [];
  private readonly known = new Map<string, KnownMachine>();
  private readonly seen = new Map<string, Seen>();
  // Whether each answered when it was last asked.
  private readonly answers = new Map<string, boolean>();
  // Locks that machines showed a browser that holds none. The control plane can make one with the owner's
  // passkey in it, so each is what to ask the passkey about and nothing more. First the one to ask about.
  private shown: Chain[] = [];
  private begun: Begun | null = null;
  // Until when the pass was good that each machine was last given an endorsement on.
  private readonly tended = new Map<string, number>();
  private readonly asking = new Map<string, Promise<Seen | null>>();
  private readonly bringing = new Map<string, Promise<unknown>>();
  // When each was last asked, and which the control plane last called online.
  private readonly asked = new Map<string, number>();
  private up: ReadonlySet<string> = new Set();
  // The store has been read, or there was nothing in it to read.
  private hasRead = false;
  private unread = false;
  private loaded: Promise<void>;
  // One at a time: whatever reads the chain or the pass and then writes it.
  private last: Promise<unknown> = Promise.resolve();
  private spare: Promise<Mine> | null = null;
  private timer: unknown;
  private over = false;
  private readonly outs = signOuts();
  private readonly unwatch: () => void;

  constructor(private readonly d: KeeperDeps) {
    this.hasRead = !knewLock(d.accountId);
    this.snap = { ...OFF, kept: this.kept, known: knewLock(d.accountId), account: this.stranger };
    this.loaded = this.load();
    this.unwatch = d.store.watch(() => {
      if (!this.over) this.loaded = this.turn(() => this.load());
    });
  }

  get view(): LockView {
    return this.snap;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  close(): void {
    this.over = true;
    this.unwatch();
    (this.d.timers ?? TIMERS).clear(this.timer);
    this.chain = this.me = this.pending = this.begun = this.spare = null;
    this.until = null;
    this.shown = [];
    this.known.clear();
    this.seen.clear();
    this.snap = { ...OFF, kept: 'loading' };
    for (const fn of [...this.listeners]) fn();
  }

  private now = (): number => Math.floor((this.d.now ?? Date.now)() / 1000);

  private turn<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.last.then(fn);
    this.last = p.catch(() => {});
    return p;
  }

  // Without a lock nothing is read, and no database is made.
  private async load(): Promise<void> {
    const { store, accountId } = this.d;
    if (!knewLock(accountId)) return;
    try {
      // The pending Change before the history: what a history read later has gone past is over for sure,
      // and never one that another tab made a moment ago.
      const waiting = await store.pending(accountId);
      const kept = await store.chain(accountId);
      const [me, ended, machines] = await Promise.all([
        store.me(accountId),
        store.ended(accountId),
        store.machines(accountId),
      ]);
      const chain = kept && (await loadChain(kept.lockId, kept));
      const old = await Promise.all(ended.map((c) => loadChain(c.lockId, c)));
      let pending = waiting;
      if (chain !== null && waiting !== null && !same(madeOn(waiting), headOf(chain))) {
        // The page that was to drop it ended first, or another Change took its place. It can go to no
        // machine any more, and kept it would stop every later one.
        if (!chain.changes.some((c) => same(c, waiting))) this.lost = kindOf(chain, waiting);
        await store.dropPending(accountId, waiting);
        pending = null;
      }
      if (this.over) return;
      this.chain = chain;
      this.me = me?.outs === this.outs ? me : null;
      this.pending = pending;
      this.ended = old;
      this.known.clear();
      for (const m of machines) this.known.set(m.machineId, m);
      this.unread = false;
    } catch {
      this.unread = true;
    }
    this.hasRead = true;
    await this.refresh();
  }

  // A lock is in force, as far as this browser knows.
  private get on(): boolean {
    return this.chain?.state.locked === true;
  }

  // This browser knew a lock in force, and what it kept of it is gone. A machine has to show it again.
  private get mislaid(): boolean {
    return this.chain === null && flagOf(this.d.accountId) === 'on';
  }

  private get kept(): Kept {
    if (this.unread || (this.hasRead && this.mislaid)) return 'unreadable';
    if (!this.hasRead) return 'loading';
    if (this.on || this.newer || (this.chain === null && this.shown.length > 0)) return 'known';
    return knewLock(this.d.accountId) ? 'over' : 'none';
  }

  // The lock kept here is over, and a machine this browser knows has signed for another since. By what is
  // stored, so that its silence does not undo it.
  private get newer(): boolean {
    const { chain } = this;
    if (chain === null || this.on) return false;
    const ours = (m: KnownMachine) => m.lockId !== null && same(m.lockId, chain.state.lockId);
    return [...this.known.values()].some(
      (m) => m.at > 0 && m.state !== 'off' && !ours(m) && this.old(m) === null,
    );
  }

  // Another account's lock is known here, and none of this one's.
  private get stranger(): boolean {
    return flagOf(this.d.accountId) === null && knowsOther(this.d.accountId);
  }

  private get live(): boolean {
    return this.until !== null && this.now() < this.until;
  }

  private async refresh(): Promise<void> {
    const { chain, me } = this;
    let until: number | null = null;
    if (chain !== null && me !== null)
      try {
        until = (await verifyPass(chain.state, me.pass, this.now())).notAfter;
      } catch (e) {
        if (!(e instanceof LockError)) throw e;
      }
    if (this.over) return;
    this.until = until;
    if (me === null && (this.on || this.shown.length > 0)) void this.holder().catch(() => {});
    this.draw();
    const timers = this.d.timers ?? TIMERS;
    timers.clear(this.timer);
    if (until !== null) {
      const ms = Math.min((until - this.now()) * 1000, MAX_TIMER_MS);
      this.timer = timers.set(() => void this.turn(() => this.refresh()), Math.max(ms, 1000));
    }
  }

  private draw(): void {
    const { chain } = this;
    const machines = new Map<string, MachineView>();
    for (const id of new Set([...this.known.keys(), ...this.answers.keys()])) {
      const m = this.known.get(id);
      const stands = chain === null ? 'unknown' : this.stands(id);
      machines.set(id, {
        stands,
        reached: this.answers.get(id) === true && stands !== 'key',
        at: m?.at || null,
        acceptsRemoved: false,
        shares: null,
        sharesCut: false,
      });
    }
    const holding = [...machines].filter(([, m]) => m.stands === 'locked').map(([id]) => id);
    const passkeys = chain !== null && this.on ? passkeyViews(chain, this.pending, holding) : [];
    if (chain !== null && this.on)
      for (const [id, m] of machines) {
        // By the head it last signed for under its own key, whoever has answered in its place since.
        const kept = this.known.get(id);
        const at = indexOf(chain, kept?.head ?? null);
        if (kept === undefined || at < 0) {
          // Under a lock that is over it takes that one's passkeys, whichever they were.
          if (kept !== undefined && this.old(kept) !== null) machines.set(id, { ...m, acceptsRemoved: true });
          continue;
        }
        const then = passkeysAt(chain, at);
        for (const p of then) {
          if (!keepsNot(chain.state.passkeys, p)) continue;
          machines.set(id, { ...m, acceptsRemoved: true });
          const n = passkeys.findIndex((q) => same(p.credentialId, q.credentialId));
          const was = passkeys[n];
          if (was === undefined) passkeys.push({ ...p, state: 'removed', acceptedBy: [id] });
          else passkeys[n] = { ...was, acceptedBy: [...was.acceptedBy, id] };
        }
      }
    const asks = this.shown.length > 0 && chain === null;
    this.snap = {
      kept: this.kept,
      state: this.on ? (this.live ? 'open' : 'locked') : asks ? 'locked' : 'off',
      until: this.live ? this.until : null,
      checked: asks || this.checked,
      asking: this.asking.size > 0,
      passkeys,
      pending: this.pending !== null && chain !== null ? kindOf(chain, this.pending) : null,
      lost: this.lost,
      account: this.stranger,
      known: knewLock(this.d.accountId),
      mayRetire: this.mayRetire,
      machines,
    };
    for (const fn of [...this.listeners]) fn();
  }

  // Only machines this browser has reason to believe count here, and only what they signed when they were
  // last asked. One that does not answer may still have the lock, or a newer one, and so may one that
  // answers under a key nobody vouches for: were that enough to stop this, the control plane could keep a
  // person who lost their passkeys from ever having Lock again. Both are named where this is offered.
  private get mayRetire(): boolean {
    const { chain } = this;
    if (chain === null || !this.on) return false;
    const off = [...this.known.values()].some(
      (m) =>
        this.answers.get(m.machineId) === true &&
        this.believed(m.machineId) &&
        m.state === 'off' &&
        m.lockId !== null &&
        same(m.lockId, chain.state.lockId),
    );
    return off && !this.inForce((id) => this.believed(id));
  }

  // One of these machines, when it was last asked, said that it has a lock: this one, a newer one, or one
  // it cannot read.
  private inForce(counts: (machineId: string) => boolean): boolean {
    const { chain } = this;
    return [...this.seen].some(([id, { report: r }]) => {
      if (this.answers.get(id) !== true || r.state === 'off' || !counts(id)) return false;
      // It was away when this lock was turned off, and has yet to be told.
      const old = chain !== null && !this.on && r.lock_id === b64(chain.state.lockId) && r.head !== undefined;
      return !(old && indexOf(chain, decodeBase64Url(r.head ?? '')) >= 0);
    });
  }

  // The key that signed this machine's last report is the one this browser holds it to.
  private believed(machineId: string): boolean {
    const [m, s] = [this.known.get(machineId), this.seen.get(machineId)];
    return m !== undefined && s !== undefined && same(m.machineKey, s.machineKey);
  }

  private stands(machineId: string): Standing {
    const m = this.known.get(machineId);
    if (m === undefined) {
      const s = this.seen.get(machineId);
      // Once the lock is over, a machine nobody here ever knew is one like any other.
      if (s !== undefined && !this.on && s.report.state === 'off') return 'never';
      return s === undefined ? 'unknown' : 'key';
    }
    if (this.seen.has(machineId) && !this.believed(machineId)) return 'key';
    if (m.at === 0) return 'unknown';
    if (m.state === 'unreadable' || m.state === 'unwritable') return m.state;
    const { chain } = this;
    const ours = chain !== null && m.lockId !== null && same(m.lockId, chain.state.lockId);
    if (m.state === 'off') return ours ? 'unlocked' : 'never';
    if (!ours) return this.old(m) === null ? 'other' : 'behind';
    if (m.state === 'joining') return m.state;
    const at = indexOf(chain, m.head);
    if (at < 0) return 'fork';
    return at === chain.heads.length - 1 ? 'locked' : 'behind';
  }

  // The lock this machine is still under, where that was turned off and another has taken its place.
  private old(m: KnownMachine): OwnChain | null {
    const { lockId, head } = m;
    if (m.state !== 'on' || lockId === null) return null;
    return (
      this.ended.find((c) => same(c.state.lockId, lockId) && !c.state.locked && indexOf(c, head) >= 0) ?? null
    );
  }

  private identity(machineId: string, s: Pick<Seen, 'machineKey' | 'keyVersion'>): MachineIdentity {
    const { cpOrigin, accountId } = this.d;
    return { cpOrigin, accountId, machineId, machineKey: s.machineKey, keyVersion: s.keyVersion };
  }

  // One asking at a time for each machine; whoever comes meanwhile gets its answer.
  private consult(machineId: string): Promise<Seen | null> {
    const running = this.asking.get(machineId);
    if (running !== undefined) return running;
    this.asked.set(machineId, this.now());
    const p = this.ask(machineId).finally(() => {
      if (this.asking.get(machineId) === p) this.asking.delete(machineId);
      // Whatever it was asked for: what it lacks is signed, and goes to it now that it is there.
      if (this.over) return;
      this.brought(machineId).catch(() => {});
      if (this.asking.size === 0) this.draw();
    });
    this.asking.set(machineId, p);
    if (this.asking.size === 1) this.draw();
    return p;
  }

  private async ask(machineId: string, hand?: Hand): Promise<Seen | null> {
    const ours = this.chain;
    let s = await this.read(machineId, ours?.state.seq ?? 0, hand);
    // Of another lock its Changes say nothing without what it began with.
    if (s !== null && ours !== null && s.report.lock_id !== undefined)
      if (s.report.lock_id !== b64(ours.state.lockId)) s = await this.read(machineId, 0);
    if (this.over) return null;
    const got = s;
    await this.turn(async () => {
      try {
        if (got !== null) await this.judge(machineId, got);
      } catch (e) {
        // What it said could not be kept, so what the view has of it is not from now.
        this.answers.delete(machineId);
        this.draw();
        throw e;
      }
      // After it was judged: until then the view has what the machine said before.
      this.answers.set(machineId, got !== null);
      await this.refresh();
    });
    return this.over ? null : got;
  }

  // All parts of one report, from the Change after number from. Null for none that is whole.
  private async read(machineId: string, from: number, hand?: Hand): Promise<Seen | null> {
    let whole: Seen | null = null;
    for (let n = 0, at = from; n < MAX_PARTS && !this.over; n++) {
      const a = await askLock(this.d, machineId, at, n === 0 ? hand : undefined);
      if (a === null) return null;
      const changes = (a.report.changes ?? []).map(decodeBase64Url);
      if (whole === null) {
        const { report, machineKey, keyVersion } = a;
        whole = { machineKey, keyVersion, report, changes, from, at: this.now() };
      } else {
        // Each part is a report of its own, and what it says must be the word of one machine. The last
        // one's head is what all of the Changes have to end at.
        if (!same(a.machineKey, whole.machineKey) || a.keyVersion !== whole.keyVersion) return null;
        whole.changes.push(...changes);
        const { first, genesis, refused } = whole.report;
        whole.report = {
          ...a.report,
          ...(first === undefined ? {} : { first }),
          ...(genesis === undefined ? {} : { genesis }),
          ...(refused === undefined ? {} : { refused }),
        };
      }
      if (a.report.more !== true) return whole;
      const next = Math.max(at, 1) + changes.length;
      if (next <= at) return null;
      at = next;
    }
    return null;
  }

  private async judge(machineId: string, s: Seen): Promise<void> {
    if (this.over) return;
    const r = s.report;
    this.seen.set(machineId, s);
    const ours = this.chain;
    if (ours === null) {
      const chain = await this.open(s);
      if (chain?.state.locked) this.offer(chain);
      const pin = this.known.get(machineId);
      if (pin !== undefined && pin.keyVersion === s.keyVersion && same(pin.machineKey, s.machineKey))
        await this.keep(this.asReported(machineId, s, 0));
      return;
    }
    let theirs: Chain | null = null;
    if (r.lock_id === b64(ours.state.lockId) && r.head !== undefined && r.seq !== undefined) {
      const head = decodeBase64Url(r.head);
      const at = indexOf(ours, head);
      if (at >= 0)
        theirs = await openChain(ours.state.lockId, { ...ours, changes: ours.changes.slice(0, at) });
      else
        try {
          // Each Change counts by the passkey that signed it. The head is what the machine signed for.
          // Those that another machine brought since this one was asked are here already.
          const since = ours.state.seq - Math.max(s.from, 1);
          const longer = await extend<Chain>(ours, s.changes.slice(since));
          if (same(headOf(longer), head)) theirs = longer;
        } catch (e) {
          if (!(e instanceof LockError)) throw e;
        }
    }
    const ahead = theirs !== null && theirs.heads.length > ours.heads.length ? theirs : null;
    const m = await this.believe(machineId, s, ahead?.state.locked ? ahead.state : ours.state);
    if (m !== null) {
      if (theirs !== null) await this.follow(ours, theirs);
      await this.keep(m);
    }
  }

  // A machine this browser believes stands at theirs: the only way the chain kept here gets longer.
  private async follow(ours: OwnChain, theirs: Chain): Promise<void> {
    const { store, accountId } = this.d;
    const { pending } = this;
    let next: OwnChain;
    if (pending !== null) {
      const s = await settle(ours, pending, theirs);
      if (s.what === 'send' || s.what === 'fork') return;
      next = s.chain;
      if (s.what === 'taken') {
        for (const p of ours.state.passkeys)
          if (keepsNot(next.state.passkeys, p) && next.state.locked) this.d.gone?.(p.credentialId);
        if (this.me !== null && hasPass(pending) && this.isIn)
          await this.keepMe({ ...this.me, pass: pending });
      }
      if (s.what === 'lost') this.lost = kindOf(ours, pending);
    } else if (compare(ours, theirs) === 'ahead') {
      next = await extend(ours, theirs.changes.slice(ours.changes.length));
    } else return;
    // Kept before this page goes by it, so that no Change is ever made on a state that is not in the
    // store. The history first: a Change still pending that it holds is dropped by the next page.
    const { first, genesis, changes, state } = next;
    await store.keepChain({ account: accountId, lockId: state.lockId, first, genesis, changes });
    this.chain = next;
    this.pending = null;
    if (pending !== null) await store.dropPending(accountId, pending);
    if (!state.locked) setFlag(accountId, 'over');
  }

  // The lock a report shows, if it is whole, of this account and of this dashboard.
  private async open(s: Seen): Promise<Chain | null> {
    const { lock_id, first, genesis } = s.report;
    if (lock_id === undefined || first === undefined || genesis === undefined) return null;
    try {
      const h = { first: decodeBase64Url(first), genesis: decodeBase64Url(genesis), changes: s.changes };
      const chain = await openChain(decodeBase64Url(lock_id), h);
      return chain.state.accountId === this.d.accountId && chain.state.rpId === this.d.rpId ? chain : null;
    } catch (e) {
      if (e instanceof LockError) return null;
      throw e;
    }
  }

  private offer(chain: Chain): void {
    const at = this.shown.findIndex((c) => same(c.state.lockId, chain.state.lockId));
    const was = this.shown[at];
    if (was === undefined) this.shown.push(chain);
    else if (compare(was, chain) === 'ahead') this.shown[at] = chain;
  }

  // The machine as this browser is to know it, or null where neither its own pin nor another of the
  // owner's browsers speaks for the key that signed.
  private async believe(machineId: string, s: Seen, state: State): Promise<KnownMachine | null> {
    const pin = this.known.get(machineId) ?? null;
    const m = this.identity(machineId, s);
    const { endorsement } = s.report;
    const e = endorsement === undefined ? null : decodeBase64Url(endorsement);
    let endorsedUntil = 0;
    try {
      if (e !== null) endorsedUntil = (await verifyEndorsement(state, e, m, this.now())).notAfter;
    } catch (err) {
      if (!(err instanceof LockError)) throw err;
    }
    try {
      await checkMachine(state, m, pin, e, this.now());
    } catch (err) {
      if (err instanceof LockError) return null;
      throw err;
    }
    return this.asReported(machineId, s, endorsedUntil);
  }

  private asReported(machineId: string, s: Seen, endorsedUntil: number): KnownMachine {
    const { state, key, lock_id, head } = s.report;
    return {
      account: this.d.accountId,
      machineId,
      machineKey: s.machineKey,
      keyVersion: s.keyVersion,
      lockKey: decodeBase64Url(key),
      state,
      endorsedUntil,
      lockId: lock_id === undefined ? (this.known.get(machineId)?.lockId ?? null) : decodeBase64Url(lock_id),
      head: head === undefined ? null : decodeBase64Url(head),
      at: s.at,
    };
  }

  private async keep(m: KnownMachine): Promise<void> {
    this.known.set(m.machineId, await this.d.store.keepMachine(m));
  }

  private get isIn(): boolean {
    return !this.over && signOuts() === this.outs;
  }

  // Signed out meanwhile, here or in another page: nothing of what was under way is written any more.
  private stillIn(): void {
    if (!this.isIn) throw new LockStop('storage');
  }

  private async keepMe(m: Omit<Me, 'outs'>): Promise<void> {
    this.stillIn();
    const me = { ...m, outs: this.outs };
    this.me = me;
    await this.d.store.keepMe(this.d.accountId, me);
  }

  // Before anything about a machine: what this browser knows has been read, or it goes no further.
  private async ready(): Promise<void> {
    await this.loaded;
    await this.last;
    if (this.over) throw new LockStop('refused');
    if (this.unread) throw new LockStop('storage');
    if (this.stranger) throw new LockStop('account');
  }

  async machine(machineId: string, named: HostKey | null, guest = false): Promise<KnownMachine | null> {
    await this.ready();
    if (knewAny()) {
      // The owner's own machine offered as somebody else's, or as another account's: the way round a pin.
      const all = await this.d.store.anyones(machineId);
      if (guest ? all.length > 0 : all.some((m) => m.account !== this.d.accountId)) throw new LockStop('key');
    }
    if (guest || (!this.on && !this.mislaid)) return null;
    const isNamed = (m: KnownMachine) =>
      named === null ||
      (named.key_version === m.keyVersion && same(decodeBase64Url(named.pub), m.machineKey));
    let m = this.known.get(machineId) ?? null;
    if (m === null || m.lockKey === null || !isNamed(m)) {
      // Only a later key can take the place of the one it is known by.
      if (m !== null && !isNamed(m) && named !== null && named.key_version <= m.keyVersion)
        throw new LockStop('key');
      if ((await this.consult(machineId)) === null) throw new LockStop('silent');
      m = this.known.get(machineId) ?? null;
      if (this.mislaid && this.shown.length > 0) throw new LockStop('unlock');
      if (m === null || m.lockKey === null || !isNamed(m)) throw new LockStop('key');
    }
    if (!this.live && m.state !== 'off') throw new LockStop('unlock');
    return m;
  }

  // The pass, and one signature over what it is used for, sealed to the machine.
  private async show(
    machineId: string,
    message: (b: Binding) => Promise<Uint8Array>,
  ): Promise<string | undefined> {
    await this.ready();
    const { chain, me } = this;
    if (chain === null || !this.on) return this.d.offered || knewLock(this.d.accountId) ? NOTHING : undefined;
    const m = this.known.get(machineId);
    if (m === undefined || m.lockKey === null) throw new LockStop('key');
    if (me === null || !this.live) return NOTHING;
    const at: Machine = this.identity(machineId, m);
    const head = headOf(chain);
    const sig = await signProof(
      me.key,
      await message({ ...at, head, pass: decodeSigned(me.pass).statement }),
    );
    const to = { cpOrigin: this.d.cpOrigin, machineId, keyVersion: m.keyVersion };
    const plain = concat(Uint8Array.of(1), head, sig, me.pass);
    return b64(await sealBox('lem-lock-shown-v1', to, m.lockKey, plain));
  }

  connection(machineId: string, a: ConnectionAsk): Promise<string | undefined> {
    return this.show(machineId, async (b) =>
      connectionMessage({
        ...b,
        connectionId: a.cid,
        permitHash: await permitHash(a.permit),
        resource: a.resource,
        action: a.action,
        hostFingerprint: a.hostFingerprint,
        browserFingerprint: a.browserFingerprint,
      }),
    );
  }

  operation(machineId: string, a: OperationAsk): Promise<string | undefined> {
    return this.show(machineId, (b) => operationMessage({ ...b, ...a }));
  }

  secret(machineId: string, epk: Uint8Array): Promise<string | undefined> {
    return this.show(machineId, async (b) =>
      secretMessage({ ...b, requestHash: await secretRequestHash(epk) }),
    );
  }

  async heed(machineId: string, code: LockCode): Promise<void> {
    await this.ready();
    if ((await this.consult(machineId)) === null) throw new LockStop('silent');
    if (this.chain === null) {
      if (this.shown.length > 0) throw new LockStop('unlock');
      // Nothing here tells whose word the report is, except where a person compared the key.
      if (this.believed(machineId) && this.known.get(machineId)?.state === 'off') return;
      throw new LockStop(this.mislaid ? 'key' : 'refused');
    }
    const stands = await this.brought(machineId);
    // Off, by its own word: it refused for something else, or was turned off a moment ago.
    if (stands === 'never' || stands === 'unlocked') return;
    if (stands !== 'locked') throw new LockStop(STOPS[stands]);
    if (!this.live) throw new LockStop('unlock');
    if (code === 'clock') throw new LockStop('clock');
  }

  // Where the machine stands once it was given what it lacks.
  private async brought(machineId: string): Promise<Standing> {
    // One hand-over at a time to each machine, the next for what is still missing then.
    const before = this.bringing.get(machineId) ?? Promise.resolve();
    const p = before.catch(() => {}).then(() => this.bring(machineId));
    this.bringing.set(machineId, p);
    try {
      return await p;
    } finally {
      if (this.bringing.get(machineId) === p) this.bringing.delete(machineId);
    }
  }

  private async bring(machineId: string): Promise<Standing> {
    const stands = this.stands(machineId);
    if (stands !== 'behind' && stands !== 'joining' && (this.pending === null || stands !== 'locked'))
      return stands;
    await this.give(machineId);
    return this.stands(machineId);
  }

  // The Changes a machine lacks, the pending one too, with this browser's endorsement beside the last.
  private async give(machineId: string): Promise<void> {
    for (let n = 0; n < MAX_PARTS; n++) {
      const { chain, pending } = this;
      const m = this.known.get(machineId);
      const seen = this.seen.get(machineId);
      if (chain === null || m === undefined || m.lockKey === null || !this.believed(machineId)) return;
      // Out of a lock that is over first, or it can take no other.
      const old = this.old(m);
      const whole = old ?? (pending === null ? chain : await extend<Chain>(chain, [pending]));
      // It was added with this lock and has no more than its ID yet.
      const none = m.state === 'joining' && seen?.report.seq === undefined;
      const at = none ? 0 : indexOf(whole, m.head);
      const missing = whole.changes.slice(at);
      if (at < 0 || (missing.length === 0 && !none)) return;
      const { s } = await this.hand(machineId, m.lockKey, m, whole, at, none);
      if (s === null || (s.report.refused !== undefined && s.report.refused !== 'endorsement')) return;
      if (!none && s.report.head === b64(m.head ?? NONE)) return;
      if (none && s.report.seq === undefined) return;
    }
  }

  // One part: of whole, what comes after its state number at, as much as fits.
  private async hand(
    machineId: string,
    lockKey: Uint8Array,
    m: KnownMachine,
    whole: Chain,
    at: number,
    withFirst: boolean,
  ): Promise<{ s: Seen | null; end: number }> {
    const changes: string[] = [];
    let size = withFirst ? b64(whole.first).length + b64(whole.genesis).length : 0;
    for (const c of whole.changes.slice(at)) {
      const text = b64(c);
      if ((size > 0 && size + text.length > MAX_PART) || changes.length === MAX_PART_CHANGES) break;
      size += text.length;
      changes.push(text);
    }
    const end = at + changes.length;
    const take: LockTake = {
      head: b64(whole.heads[end] ?? NONE),
      changes,
      ...(withFirst ? { first: b64(whole.first), genesis: b64(whole.genesis) } : {}),
    };
    if (end === whole.changes.length && whole.state.locked) {
      const endorsement = await this.vouch(machineId, m);
      if (endorsement !== undefined) take.endorsement = endorsement;
    }
    return { s: await this.ask(machineId, { lockKey, keyVersion: m.keyVersion, take }), end };
  }

  // This browser's word for a machine it knows, on the pass it has once the pending Change is taken.
  private async vouch(machineId: string, m: KnownMachine): Promise<string | undefined> {
    const { me, pending } = this;
    if (me === null) return undefined;
    const next = pending !== null && hasPass(pending) ? pending : null;
    if (next === null && (!this.live || pending !== null)) return undefined;
    return b64(await endorse(me.key, this.identity(machineId, m), next ?? me.pass));
  }

  async tend(machineId: string): Promise<void> {
    // It is there, so it can be given what was signed while it was not.
    if (this.pending !== null && this.on) await this.consult(machineId);
    const m = this.known.get(machineId);
    const { until, chain } = this;
    if (!this.on || !this.live || until === null || chain === null || this.pending !== null) return;
    if (m === undefined || m.lockKey === null || m.endorsedUntil >= until) return;
    if (this.tended.get(machineId) === until) return;
    this.tended.set(machineId, until);
    const endorsement = await this.vouch(machineId, m);
    if (endorsement === undefined) return;
    const take = { head: b64(headOf(chain)), changes: [], endorsement };
    await this.ask(machineId, { lockKey: m.lockKey, keyVersion: m.keyVersion, take });
  }

  // Made ahead where a touch is likely: it has to follow the press at once. One key for good.
  private holder(): Promise<Mine> {
    if (this.me !== null) return Promise.resolve(this.me);
    if (this.spare === null) {
      const made = browserPair();
      made.catch(() => {
        if (this.spare === made) this.spare = null;
      });
      this.spare = made;
    }
    return this.spare;
  }

  // Not ready(): the touch is the person's word on which lock is theirs, and an account that is another's
  // has no lock that this passkey opens.
  private async readable(): Promise<void> {
    await this.loaded;
    if (this.over || this.unread) throw new LockStop('storage');
  }

  async unlock(k: Pick<Passkeys, 'touch'>, machineId?: string): Promise<Outcome> {
    await this.readable();
    const other = machineId === undefined ? null : await this.otherLock(machineId);
    if (machineId !== undefined && other === null) return 'no-machine';
    // No passkey signs for a lock that only this browser remembers: each machine may have gone on since and
    // refuse the pass, and whoever keeps their answers back would choose what is signed for. Asked here
    // only where nobody was before the press, for a wait can cost the press its dialog.
    if (other === null && this.on && !this.checked) {
      await this.hear();
      if (!this.checked) return 'no-machine';
    }
    const { chain } = this;
    const target = other ?? (chain === null ? this.shown[0] : undefined);
    if (target === undefined && !this.on) return 'no-machine';
    const over = chain?.state.lockId ?? null;
    const mine = await this.holder();
    const who = { accountId: this.d.accountId, browserKey: mine.browserKey };
    const from = this.now() - BACK_S;
    const outcome = await attempt(async () => {
      if (target !== undefined) {
        const joined = await join(target, who, from, k.touch);
        await this.turn(() => this.adopt(joined.chain, { ...mine, pass: joined.pass }, over));
      } else if (chain !== null) {
        const pass = await newPass(chain, who, from, k.touch);
        await this.turn(() => this.keepLive({ ...mine, pass }));
      }
    });
    if (outcome === 'done') {
      await this.turn(() => this.judgeAll());
      // A Change that ended every pass arrived while the person was touching.
      if (!this.live) return 'needs-unlock';
    }
    // Perhaps this one was made up, and the next is the owner's.
    else if (outcome === 'other-passkey' && other === null && target !== undefined)
      this.shown = [...this.shown.filter((c) => c !== target), target];
    return outcome;
  }

  // The lock of a machine this browser knows by its key, where it is another than the one kept here.
  private async otherLock(machineId: string): Promise<Chain | null> {
    // What it said while this browser held another chain is only what came after that one's.
    if (this.seen.get(machineId)?.report.first === undefined) await this.consult(machineId);
    const s = this.seen.get(machineId);
    if (s === undefined || this.stands(machineId) !== 'other') return null;
    const chain = await this.open(s);
    if (chain === null || !chain.state.locked) return null;
    // One that another took the place of is an old one, whoever shows it.
    return this.ended.some((c) => same(c.state.lockId, chain.state.lockId)) ? null : chain;
  }

  // Not one that is over already: another tab may have put a good one there.
  private async keepLive(me: Omit<Me, 'outs'>): Promise<void> {
    if (this.chain === null) return;
    try {
      await verifyPass(this.chain.state, me.pass, this.now());
    } catch (e) {
      if (e instanceof LockError) return;
      throw e;
    }
    await this.keepMe(me);
  }

  // Only for a chain that a touch has just shown to be the owner's, or that was just made. Pins stay. False
  // where another tab was first with another lock, which then stands.
  // over: the lock kept here when the person was asked. Another tab may have made or joined one during the
  // touch, and this page may know of it by now.
  private async adopt(chain: OwnChain, me: Omit<Me, 'outs'>, over: Uint8Array | null): Promise<boolean> {
    this.stillIn();
    const { store, accountId } = this.d;
    const { first, genesis, changes, state } = chain;
    const was = flagOf(accountId);
    // The flag before the chain: a chain that is there without it would read as no lock.
    setFlag(accountId, 'on');
    const next: KeptChain = { account: accountId, lockId: state.lockId, first, genesis, changes };
    let kept: KeptChain;
    try {
      kept = await store.replaceChain(next, over);
    } catch (e) {
      setFlag(accountId, was);
      throw e;
    }
    this.shown = [];
    if (kept === next) {
      if (this.chain !== null && !same(this.chain.state.lockId, state.lockId))
        this.ended = [...this.ended, this.chain];
      this.chain = chain;
      this.pending = null;
    } else {
      await this.load();
      if (this.chain?.state.locked === false) setFlag(accountId, 'over');
      if (!same(kept.lockId, state.lockId)) return false;
    }
    await this.keepLive(me);
    return true;
  }

  // A machine this browser believes has answered since the page opened.
  private get checked(): boolean {
    return [...this.seen.keys()].some((id) => this.believed(id));
  }

  // Until one of the machines known here has answered, or none did.
  private async hear(): Promise<void> {
    const all = [...this.known.keys()].map((id) => this.consult(id));
    await new Promise<void>((resolve) => {
      for (const p of all)
        void p.then(
          () => this.checked && resolve(),
          () => {},
        );
      void Promise.allSettled(all).then(() => resolve());
    });
  }

  // What was reported before this browser could tell what to make of it.
  private async judgeAll(): Promise<void> {
    for (const [id, s] of [...this.seen]) await this.judge(id, s);
    await this.refresh();
  }

  async turnOn(
    k: Passkeys,
    name: string,
    machines: readonly MachineSummary[],
    created: (again: () => void) => void,
  ): Promise<Exclude<Outcome, 'done'> | TurnedOn> {
    await this.ready();
    if (this.locked) return 'locked';
    const there = machines.filter((m) => m.online).map((m) => m.machine_id);
    if (there.length === 0) return 'no-machine';
    const { accountId, rpId, cpOrigin } = this.d;
    if (this.begun === null) {
      const lock = await newLock();
      const { lockId } = lock;
      const outcome = await attempt(async () => {
        const made = await k.create(createOptions({ rpId, lockId, name, existing: [] }));
        this.begun = { lock, passkey: createdPasskey(made, this.now()) };
      });
      if (outcome !== 'done') return outcome;
    }
    const { begun } = this;
    if (begun === null) return 'no-machine';
    // Once more before anything is signed: a second lock beside a first would shut one of them out. Those
    // that said nothing a moment ago are not waited for again.
    const heard = there.filter((id) => this.answers.get(id) !== false);
    const now = await this.lookAt(heard.length > 0 && !this.on ? heard : there);
    if (now !== 'none') return this.locked ? 'locked' : 'no-machine';
    const mine = await this.holder();
    await new Promise<void>((resolve) => created(resolve));
    // Another tab may have been first meanwhile.
    if (this.locked) return 'locked';
    const over = this.chain?.state.lockId ?? null;
    const { lock, passkey } = begun;
    const { lockId } = lock;
    const from = this.now() - BACK_S;
    let first = true;
    const outcome = await attempt(async () => {
      const { browserKey } = mine;
      const pass = {
        lockId,
        accountId,
        browserKey,
        issuedAt: from,
        notAfter: from + MAX_LIFE,
        epoch: lockId,
      };
      const statement = encodeFirst({
        lockId,
        accountId,
        rpId,
        origins: [cpOrigin],
        passkeys: [passkey],
        pass,
      });
      const signed = await sign(lockId, rpId, statement, k.touch);
      this.begun = null;
      const genesis = await lock.genesis(statement);
      const chain = await loadChain(lockId, { first: signed, genesis, changes: [] });
      await verifyPass(chain.state, signed, this.now());
      await this.turn(async () => {
        first = await this.adopt(chain, { ...mine, pass: signed }, over);
        if (!first) return;
        // The keys of the listed machines that answered are taken at the control plane's word, this once
        // and where there is no pin: until this moment this browser had nothing to know them by.
        for (const id of there) {
          const s = this.seen.get(id);
          if (s !== undefined && !this.known.has(id)) await this.keep(this.asReported(id, s, 0));
        }
        await this.judgeAll();
      });
    });
    if (outcome !== 'done') return outcome;
    if (!first) return 'locked';
    await Promise.all(there.map((id) => this.lockMachine(id).catch(() => {})));
    // By what each has signed, and not by how the asking went.
    const on = (id: string) => this.answers.get(id) === true && this.stands(id) === 'locked';
    const ids = machines.map((m) => m.machine_id);
    return { locked: ids.filter(on), notLocked: ids.filter((id) => !on(id)) };
  }

  async lockMachine(machineId: string): Promise<void> {
    await this.ready();
    if (!this.on || !this.live) throw new LockStop('unlock');
    if ((await this.consult(machineId)) === null) throw new LockStop('silent');
    let stands = await this.brought(machineId);
    if (stands === 'never') {
      await this.start(machineId);
      // Its answer may be lost: by then the machine has a new secret. What it reports is what counts.
      if ((await this.consult(machineId)) === null) throw new LockStop('silent');
      stands = this.stands(machineId);
    }
    if (stands !== 'locked') throw new LockStop(STOPS[stands]);
    await this.tend(machineId);
  }

  private async start(machineId: string): Promise<void> {
    const { chain, me } = this;
    const m = this.known.get(machineId);
    if (chain === null || me === null || m === undefined || m.lockKey === null) return;
    // The first pass brings the lock with it. With any other the machine has to have been given the chain.
    if (chain.changes.length > 0 || !same(me.pass, chain.first)) {
      let at = 0;
      do {
        const { s, end } = await this.hand(machineId, m.lockKey, m, chain, at, at === 0);
        if (s === null || s.report.refused !== undefined || (end === at && at > 0)) return;
        at = end;
      } while (at > 0 && at < chain.changes.length);
    }
    const args = {
      lock_id: b64(chain.state.lockId),
      head: b64(headOf(chain)),
      genesis: b64(chain.genesis),
    };
    const target = { kind: 'machine' as const, id: machineId };
    await this.d.run(machineId, { kind: 'lock.start', key: opKey(), target, args }).catch(() => {});
  }

  async change(c: Change, k: Pick<Passkeys, 'touch'>, machines: readonly MachineSummary[]): Promise<Outcome> {
    await this.ready();
    if (!this.on) return 'needs-unlock';
    const there = machines.filter((m) => m.online).map((m) => m.machine_id);
    if (this.pending !== null) await this.send(there);
    if (this.pending !== null) return 'pending';
    // On the newest state there is, and only where it can be handed over at once: two Changes made on one
    // state are two branches.
    if (!(await this.newest(there))) return 'no-machine';
    const { chain } = this;
    if (chain === null || !this.on) return 'needs-unlock';
    const mine = await this.holder();
    const who = { accountId: this.d.accountId, browserKey: mine.browserKey };
    this.lost = null;
    let made = NONE;
    let first = true;
    let late = false;
    const outcome = await attempt(async () => {
      made = await newChange(chain, editOf(chain.state, c), who, this.now() - BACK_S, k.touch);
      await this.turn(async () => {
        this.stillIn();
        // Another Change arrived during the touch. No machine can take this one any more.
        late = this.chain === null || !same(headOf(this.chain), headOf(chain));
        if (late) return;
        // Before it goes anywhere: after a reload the same bytes have to be sent again.
        first = await this.d.store.keepPending(this.d.accountId, made);
        if (!first) return this.load();
        this.pending = made;
        if (this.me === null && hasPass(made)) await this.keepMe({ ...mine, pass: made });
        await this.refresh();
      });
    });
    if (outcome !== 'done') return outcome;
    if (!first) return 'pending';
    if (!late) await this.send(there);
    // Another tab may have settled it, so the history says what became of it.
    if ((!late && this.pending !== null) || this.chain?.changes.some((x) => same(x, made))) return 'done';
    this.lost = kindOf(chain, made);
    this.draw();
    return 'lost';
  }

  private async newest(there: readonly string[]): Promise<boolean> {
    // Every one of them, for any may have a Change the others lack. Not those that said nothing a moment
    // ago: the press waits for this.
    const heard = there.filter((id) => this.answers.get(id) !== false);
    const asked = heard.length > 0 ? heard : there;
    await Promise.all(asked.map((id) => this.consult(id)));
    const at = asked.filter((id) => this.answers.get(id) === true);
    if (at.some((id) => this.stands(id) === 'locked')) return true;
    for (const id of at) if ((await this.brought(id)) === 'locked') return true;
    return false;
  }

  // The pending Change to every machine that is there. To one alone first, so that what became of it is
  // known before the others hear of it.
  private async send(there: readonly string[]): Promise<void> {
    const hand = async (id: string) => {
      if ((await this.consult(id)) !== null) await this.brought(id);
    };
    let n = 0;
    while (n < there.length && this.pending !== null) await hand(there[n++] ?? '');
    await Promise.all(there.slice(n).map(hand));
  }

  async taken(machineId: string): Promise<void> {
    await this.ready();
    // An answer under way may be from before what the caller waits for.
    await this.asking.get(machineId);
    const answered = (await this.consult(machineId)) !== null;
    if (answered && this.chain === null) {
      // It lost what it knew, and cannot tell what the machine has.
      if (this.mislaid || this.shown.length > 0) throw new LockStop('unlock');
      return;
    }
    if (answered) await this.brought(machineId);
    const there = (): boolean => {
      if (this.over) throw new LockStop('silent');
      if (this.answers.get(machineId) !== true || this.pending !== null) return false;
      const stands = this.stands(machineId);
      if (stands === 'behind' || stands === 'joining' || stands === 'unknown') return false;
      if (this.on ? stands === 'locked' : stands === 'unlocked' || stands === 'never') return true;
      throw new LockStop(STOPS[stands === 'locked' ? 'behind' : stands]);
    };
    if (there()) return;
    await new Promise<void>((resolve, reject) => {
      const off = this.subscribe(() => {
        try {
          if (!there()) return;
          resolve();
        } catch (e) {
          reject(e instanceof Error ? e : new Error(String(e)));
        }
        off();
      });
    });
  }

  newPasskey(name: string): PublicKeyCredentialCreationOptions {
    if (this.chain === null || !this.on) throw new LockStop('unlock');
    const { lockId, rpId, passkeys } = this.chain.state;
    return createOptions({ rpId, lockId, name, existing: passkeys });
  }

  async delegate(
    at: { machineId: string; resource: string; guest?: boolean },
    tabKey: Uint8Array,
  ): Promise<{ handover: Uint8Array } | 'off' | null> {
    const { machineId, resource, guest = false } = at;
    if (guest) {
      await this.machine(machineId, null, true);
      return null;
    }
    await this.ready();
    if (!this.on && !this.mislaid) {
      // Without a pin a pane opens it too, as before there was a lock.
      if (this.chain === null || !this.known.has(machineId)) return null;
      if ((await this.consult(machineId)) === null) throw new LockStop('silent');
      const stands = await this.brought(machineId);
      if (stands === 'unlocked' || stands === 'never') return 'off';
      throw new LockStop(STOPS[stands === 'locked' ? 'behind' : stands]);
    }
    // What it said in another session will not do: it may have another key to seal to since, or have taken
    // a Change that ended this browser's pass, and the tab could not find out.
    if (!this.believed(machineId)) await this.consult(machineId);
    const m = await this.machine(machineId, null);
    const action = actionFor(resource);
    if (m === null || action === null) throw new LockStop('refused');
    const identity = this.identity(machineId, m);
    const tab = { ...identity, resource, action, tabKey };
    const { me } = this;
    if (m.state === 'off') return { handover: writeHandover({ ...tab, lockKey: null, delegation: null }) };
    if (me === null || !this.live || m.lockKey === null) throw new LockStop('unlock');
    // It lives as long as the pass, so not even a page that has yet to hear of a sign-out signs one.
    this.stillIn();
    const delegation = await delegate(me.key, tab, me.pass);
    return { handover: writeHandover({ ...tab, lockKey: m.lockKey, delegation }) };
  }

  // There is a lock, as far as can be told now.
  private get locked(): boolean {
    if (this.on) return !this.mayRetire;
    // Under whichever key: a second lock beside a first shuts one of them out, and Lock that cannot be
    // turned on yet is only what silence would do too.
    if (this.inForce(() => true) || (this.chain === null && this.shown.length > 0)) return true;
    // It knew one and lost what it kept: that one is over only by the word of a machine it believes.
    const off = [...this.known.values()].some(
      (m) => m.state === 'off' && this.answers.get(m.machineId) === true && this.believed(m.machineId),
    );
    return this.mislaid && !off;
  }

  async look(machines: readonly MachineSummary[]): Promise<'none' | 'locked' | 'silent'> {
    await this.ready();
    const there = machines.filter((m) => m.online).map((m) => m.machine_id);
    this.away(new Set(there));
    return machines.length > 0 && there.length === 0 ? 'silent' : this.lookAt(there);
  }

  // What the machines have said, and never what this browser remembers.
  private said(answered: boolean): 'none' | 'locked' | 'silent' {
    if (this.on) {
      if (this.mayRetire) return 'none';
      return this.inForce((id) => this.believed(id)) ? 'locked' : 'silent';
    }
    if (!this.locked) return answered ? 'none' : 'silent';
    return this.inForce(() => true) || this.shown.length > 0 ? 'locked' : 'silent';
  }

  private async lookAt(there: readonly string[]): Promise<'none' | 'locked' | 'silent'> {
    let answered = false;
    const one = new Promise<'locked'>((resolve) => {
      for (const id of there)
        this.consult(id)
          .then((s) => {
            answered ||= s !== null;
            if (s === null || s.report.state === 'off' || (this.on && !this.believed(id))) return;
            if (this.said(true) === 'locked') resolve('locked');
          })
          .catch(() => {});
    });
    const all = Promise.all(there.map((id) => this.consult(id))).then(() =>
      this.said(answered || there.length === 0),
    );
    return Promise.race([one, all]);
  }

  // Whoever is not there cannot be asked, and what it said before is no answer any more.
  private away(there: ReadonlySet<string>): void {
    const gone = [...this.answers.keys()].filter((id) => !there.has(id));
    for (const id of gone) this.answers.delete(id);
    if (gone.length > 0) this.draw();
  }

  online(machines: readonly MachineSummary[]): void {
    const up = new Set(machines.filter((m) => m.online).map((m) => m.machine_id));
    const were = this.up;
    this.up = up;
    const run = async () => {
      await this.loaded;
      if (this.over) return;
      this.away(up);
      const due = (id: string) => !were.has(id) || this.now() - (this.asked.get(id) ?? 0) >= AGAIN_S;
      await this.send(this.wanted(up).filter(due));
    };
    run().catch(() => {});
  }

  // Of the machines that are there: those that have not signed for everything this browser holds signed,
  // those it has heard nothing from since Lock is on, such as one that was off at the time; and all it
  // knows while a Change is on its way, or while a person may press Unlock and none has answered yet.
  private wanted(up: ReadonlySet<string>): string[] {
    const all = this.pending !== null || (this.on && !this.live && !this.checked);
    return [...up].filter((id) => {
      if (all && this.known.has(id)) return true;
      const stands = this.chain === null ? null : this.stands(id);
      return stands === 'behind' || (this.on && stands === 'unknown');
    });
  }

  forNew(): { id: Uint8Array; head: Uint8Array } | null {
    if (this.on && this.chain !== null) return { id: this.chain.state.lockId, head: headOf(this.chain) };
    if (this.mislaid || this.unread || this.newer || this.shown.length > 0) throw new LockStop('unlock');
    return null;
  }

  async added(machineId: string, key: Uint8Array, keyVersion: number): Promise<void> {
    await this.ready();
    if (!this.on) return;
    await this.turn(async () => {
      const pin = this.known.get(machineId);
      if (pin !== undefined && (pin.keyVersion !== keyVersion || !same(pin.machineKey, key)))
        throw new LockStop('key');
      if (pin === undefined) await this.keep(this.fresh(machineId, key, keyVersion));
      await this.refresh();
    });
  }

  private fresh = (machineId: string, machineKey: Uint8Array, keyVersion: number): KnownMachine => ({
    account: this.d.accountId,
    machineId,
    machineKey,
    keyVersion,
    lockKey: null,
    state: 'off',
    endorsedUntil: 0,
    lockId: this.known.get(machineId)?.lockId ?? null,
    head: null,
    at: 0,
  });

  async trust(machineId: string, code: string): Promise<boolean> {
    await this.ready();
    const s = await this.consult(machineId);
    if (s === null) throw new LockStop('silent');
    const plain = (x: string) => x.toUpperCase().replace(/[^A-Z2-7]/g, '');
    if (plain(code) !== plain(await humanFingerprint(s.machineKey))) return false;
    await this.turn(async () => {
      this.stillIn();
      const m = this.fresh(machineId, s.machineKey, s.keyVersion);
      // The code was read off the machine itself, which is better than whatever was the reason for the pin.
      await this.d.store.dropMachine(this.d.accountId, machineId);
      await this.keep(m);
      await this.judge(machineId, s);
      await this.refresh();
    });
    return true;
  }

  async forget(machineId: string): Promise<void> {
    await this.ready();
    await this.turn(async () => {
      if (this.known.has(machineId)) await this.d.store.dropMachine(this.d.accountId, machineId);
      this.known.delete(machineId);
      this.seen.delete(machineId);
      this.answers.delete(machineId);
      this.draw();
    });
  }

  async accept(): Promise<void> {
    if (flagOf(this.d.accountId) === null) setFlag(this.d.accountId, 'accepted');
    this.draw();
  }
}
