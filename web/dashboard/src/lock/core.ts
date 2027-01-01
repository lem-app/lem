// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Whatever is said of a machine's lock goes through judge() alone: first whose key signed it, then the history,
// and only then what is kept, shown or handed on.

import { decodeBase64Url, encodeBase64Url, humanFingerprint, permitHash } from '@lem/runtime/lem-protocol.js';
import { OperationUnsettled, TIMERS } from '@/api/operations';
import type { HostKey, LockCode, MachineSummary } from '@/api/types';
import { opKey } from '@/lib/ids';
import { secretRequestHash } from '@/machine/operate';
import { sealBox } from './box';
import {
  compare,
  extend,
  headOf,
  indexOf,
  loadChain,
  newLock,
  openChain,
  settle,
  type Chain,
  type OwnChain,
} from './chain';
import {
  attempt,
  editOf,
  hasPass,
  holdsChange,
  kindOf,
  madeOn,
  making,
  passkeyViews,
  saved,
  withRemoved,
} from './changes';
import { concat, LockError, same } from './codec';
import { Handover, type Lacking } from './handover';
import { namesKeyId, newNamesKey, sealLabel } from './label';
import { Leftovers } from './leftovers';
import { NamesKey, readsNames } from './names-key';
import { Network } from './network';
import { PasskeyNames } from './passkey-names';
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
import { NewsReader, readNote, watchNote, withOwn, type News } from './news';
import { holds, Machines, type Of, type Seen, type Where } from './machines';
import { Offers } from './offer';
import { phaseOf, type Phase } from './phase';
import { mayKeep, mayUse, passFor, type Mine, type SignIn } from './pass';
import { createdPasskey, createOptions, decodeSigned } from './passkey';
import { staysPut } from './passkey-kind';
import {
  connectionMessage,
  operationMessage,
  secretMessage,
  signProof,
  type Binding,
  type Machine,
} from './proof';
import { verifyPass } from './state';
import { encodeFirst, type Passkey } from './statements';
import {
  flagOf,
  knewAny,
  knewLock,
  keepOffAt,
  knowsOther,
  sameHistory,
  setFlag,
  signOuts,
  type KeptChain,
  type KnownMachine,
  type Me,
  type Offer,
} from './store';
import {
  ANSWERED_FOR,
  CHECKED,
  CONFIRMS,
  everyOne,
  HAS_LOCK,
  heardEnough,
  IN_FORCE,
  lacking,
  MAY_RETIRE,
  newEnough,
  STILL_OURS,
  tellsNews,
  underLock,
  upToDate,
} from './questions';
import { actionFor, NOTHING, writeHandover, type ConnectionAsk } from './tab';
import { toldIn } from './report';
import { LAST_SEQ } from './roster';
import { begin, join, newChange, newPass, newRoster, passUnder, type Newcomer, type Touch } from './touch';
import { madeHere } from './transports';
import { noteClear, noteTrust, passEnd, trustNow, watchReturn, type BrowserTrust, type Term } from './trust';
import { delegate, type MachineIdentity } from './vouch';

// Passes are dated back by this, for a browser whose clock is a little fast.
const BACK_S = 5 * 60;
const MAX_TIMER_MS = 0x7fffffff;
// A machine that is there and still lacks a Change is asked again no sooner, in seconds.
const AGAIN_S = 30;
// A machine that was not heard for this long is asked what other browsers did.
const NEWS_S = 60 * 60;

// A passkey made for a lock that has not begun: the second touch did not come.
interface Begun {
  lock: Awaited<ReturnType<typeof newLock>>;
  passkey: Passkey;
  namesKey: Uint8Array;
}

interface NewLock {
  chain: OwnChain;
  namesKeyId: Uint8Array;
}

interface NamesOf {
  key: Uint8Array | null;
  // This Change gives the lock its first names, and these machines get the key.
  begins: boolean;
  listed: readonly string[];
}

// kept is written in place and not returned: what follows the write to the disk can fail, and change() must not
// count the passkey as unsigned then.
interface Making {
  chain: OwnChain;
  added: Uint8Array | null;
  names: NamesOf;
  made: Uint8Array;
  // over: also until it was signed.
  kept: 'kept' | 'other' | 'over';
}

interface Terms {
  mine: Mine;
  who: Newcomer;
  term: Term;
}

// done: also where there was nothing in the store to read.
type Stored = 'loading' | LockView['unread'] | 'done';
const isUnread = (s: Stored): s is LockView['unread'] => s === 'storage' || s === 'newer';

interface Opens {
  chain: OwnChain;
  me: Me;
}

const NONE = new Uint8Array();
const b64 = encodeBase64Url;
const hasLockKey = (m: KnownMachine | null): m is Lacking['to'] => m !== null && m.lockKey !== null;

const STOPS: Record<Exclude<Where, 'locked'>, Stop> = {
  behind: 'stuck',
  joining: 'stuck',
  fork: 'stuck',
  other: 'unlock',
  never: 'refused',
  unlocked: 'ended',
  unreadable: 'stuck',
  unwritable: 'stuck',
  identity: 'identity',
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
  private readonly machines = new Machines(() => ({ chain: this.chain, ended: this.ended }));
  // Locks that machines showed a browser that holds none. The control plane can make one with the owner's
  // passkey in it, so each is what to ask the passkey about and nothing more. First the one to ask about.
  private shown: Chain[] = [];
  private begun: Begun | null = null;
  // The last passkey did not show which lock it is of, so the next press asks for any: it then has to say.
  private unsaid = false;
  private readonly leftovers: Leftovers;
  private readonly offers: Offers;
  private readonly handover: Handover;
  private readonly network: Network;
  // Each lock.start under way, by its key: the chain that the machine was handed, and the pass that is good there.
  private readonly starting = new Map<string, Opens>();
  private stored: Stored;
  private loaded: Promise<void>;
  // One at a time: whatever reads the chain or the pass and then writes it.
  private last: Promise<unknown> = Promise.resolve();
  private spare: Promise<Mine> | null = null;
  private readonly names: PasskeyNames;
  private readonly namesKey: NamesKey;
  private timer: unknown;
  private over = false;
  private readonly outs = signOuts();
  private readonly unwatch: (() => void)[];
  // The machines' secrets kept while the person trusts this browser, or before they said, have yet to go.
  private secretsToGo: boolean;
  private readonly reader: NewsReader;

  constructor(private readonly d: KeeperDeps) {
    this.names = new PasskeyNames(d.names);
    this.handover = new Handover(d, this.machines, {
      now: this.now,
      isOver: () => this.over,
      chain: () => this.chain,
      roster: () => this.network.place,
      judged: (id, s) => this.judged(id, s),
      sweep: () => this.sweep(),
      brought: (id) => this.brought(id),
      draw: () => this.draw(),
    });
    this.secretsToGo = noteTrust(d.accountId, d.trust.now());
    this.stored = knewLock(d.accountId) ? 'loading' : 'done';
    const page = {
      now: this.now,
      isOver: () => this.over,
      isIn: () => this.isIn,
      isLive: () => this.live,
      isChecked: () => this.checked,
      isTrusted: () => this.browser.is === 'trusted',
      isShown: () => this.shown.length > 0,
      chain: () => this.chain,
      ended: () => this.ended,
      pending: () => this.pending,
      phase: () => this.phase(),
      ids: (of: Of) => this.ids(of),
      answeredFor: () => this.answeredFor,
      view: () => this.snap,
      load: () => this.load(),
      keep: (m: KnownMachine) => this.keep(m),
      refresh: () => this.refresh(),
      draw: () => this.draw(),
      turn: <T>(fn: () => Promise<T>) => this.turn(fn),
    };
    this.offers = new Offers(d, page);
    this.reader = new NewsReader(d.accountId, page);
    this.leftovers = new Leftovers(d, this.machines, page);
    this.namesKey = new NamesKey(d, this.names, this.machines, page);
    this.network = new Network(d, this.machines, page);
    this.snap = { ...OFF, offered: d.offered, kept: this.kept, account: this.stranger };
    this.loaded = this.load();
    const reload = () => this.reload();
    this.unwatch = [
      d.store.watch(reload),
      watchNote(d.accountId, reload),
      watchReturn(reload),
      d.trust.watch(() => {
        if (this.over) return;
        if (noteTrust(d.accountId, d.trust.now())) this.secretsToGo = true;
        this.draw();
        reload();
      }),
    ];
  }

  get view(): LockView {
    return this.snap;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private reload(): void {
    if (!this.over) this.loaded = this.turn(() => this.load());
  }

  close(): void {
    this.over = true;
    this.leftovers.close();
    for (const fn of this.unwatch) fn();
    (this.d.timers ?? TIMERS).clear(this.timer);
    this.chain = this.me = this.pending = this.begun = this.spare = null;
    this.until = null;
    this.shown = [];
    this.machines.close();
    this.reader.close();
    this.snap = { ...OFF, offered: this.d.offered, kept: 'loading' };
    for (const fn of [...this.listeners]) fn();
  }

  // Whether this page still has what it held while the person trusted this browser, though they no longer do.
  get holdsUntrusted(): boolean {
    return this.secretsToGo && this.browser.is === 'short' && knewLock(this.d.accountId);
  }

  private get browser(): BrowserTrust {
    return trustNow(this.d.accountId, this.d.trust.now());
  }

  // Accident A10: the one this page was opened in, though another page has signed out since. This one hears of
  // that when it reads the store again.
  private get signIn(): SignIn {
    return { outs: this.outs, browser: this.browser };
  }

  private readonly signInNow = (): SignIn | null =>
    this.over ? null : { outs: signOuts(), browser: this.browser };

  private term(): Term {
    const { browser } = this;
    const from = this.now() - BACK_S;
    const until = passEnd(browser, from);
    if (until <= this.now()) throw new LockStop('clock');
    return { from, until };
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
    // Before the history, which then has all that the note goes by.
    const text = readNote(accountId);
    try {
      // The pending Change before the history: what a history read later has gone past is over for sure,
      // and never one that another tab made a moment ago.
      const waiting = await store.pending(accountId);
      const kept = await store.chain(accountId);
      const [me, ended, machines, roster] = await Promise.all([
        store.me(accountId),
        store.ended(accountId),
        store.machines(accountId),
        store.roster(accountId),
      ]);
      const chain = kept && (await loadChain(kept.lockId, kept));
      const old = await Promise.all(ended.map((c) => loadChain(c.lockId, c)));
      let pending = waiting;
      if (chain !== null && waiting !== null && !same(madeOn(waiting), headOf(chain))) {
        // The page that was to drop it ended first, or another Change took its place. It can go to no
        // machine any more, and kept it would stop every later one.
        if (!(await holdsChange(chain, waiting))) await this.losing(chain, waiting);
        await store.dropPending(accountId, waiting);
        pending = null;
      }
      if (this.over) return;
      this.chain = chain;
      await this.use(me);
      this.pending = pending;
      this.ended = old;
      this.reader.take(text);
      const known = new Map(this.ids('known').map((id) => [id, this.machines.at(id).pin]));
      this.machines.load(machines);
      this.network.load(roster);
      // Another tab heard of these first. This page may still hold the secrets from before.
      if (this.stored !== 'loading')
        for (const m of machines) this.tellRenewed(m, known.get(m.machineId)?.lockKey ?? null);
      if (this.holdsUntrusted) {
        this.secretsToGo = false;
        void this.dropSecrets();
      }
      this.stored = 'done';
    } catch (e) {
      this.stored = e instanceof LockError && e.code === 'newer' ? 'newer' : 'storage';
    }
    this.reader.hasRead(text);
    await this.refresh();
  }

  private async dropSecrets(): Promise<void> {
    const gone = await Promise.all(this.ids('known').map((id) => this.d.untrusted?.(id)));
    if (gone.every((g) => g === true)) noteClear(this.d.accountId);
  }

  private async use(kept: Me | null): Promise<void> {
    const may = kept !== null && mayUse(kept, this.signIn);
    // One of another count of sign-outs may be the good one of a page opened since. Where this one cannot be
    // deleted it still opens nothing.
    if (!may && kept?.outs === this.outs) await this.d.store.dropMe(this.d.accountId, kept).catch(() => {});
    this.me = may ? kept : null;
  }

  // The person has just said that they do not trust this browser. One made since they last said so is short
  // already, and goes too.
  endPass(): void {
    const { store, accountId } = this.d;
    if (!knewLock(accountId)) return;
    this.me = null;
    this.secretsToGo = true;
    this.draw();
    void this.turn(async () => {
      const kept = await store.me(accountId);
      if (kept?.outs === this.outs) await store.dropMe(accountId, kept);
    }).catch(() => {});
    this.reload();
  }

  private phase(): Phase {
    return phaseOf(this.d.accountId, this.chain, this.machines);
  }

  // The lock kept here and its epoch, once a machine that a person vouched for has signed on this visit that
  // it stands there. What was kept alone may be over. Neither comes again after another took its place.
  get confirmed(): Uint8Array | null {
    const { chain } = this;
    if (chain === null || this.phase() !== 'held') return null;
    const said = this.machines.some(
      CONFIRMS,
      ({ where, pin }) => where === 'locked' && pin?.vouched === true,
    );
    return said ? concat(chain.state.lockId, chain.state.epoch) : null;
  }

  // A Change for a lock that is over goes to no machine any more.
  private get due(): Uint8Array | null {
    return this.phase() === 'held' ? this.pending : null;
  }

  private get mayBeInForce(): boolean {
    return ['held', 'mislaid'].includes(this.phase());
  }

  private get kept(): Kept {
    if (this.stored === 'loading') return 'loading';
    if (this.stored !== 'done') return 'unreadable';
    return knewLock(this.d.accountId) || this.shown.length > 0 ? 'known' : 'none';
  }

  private get state(): LockView['state'] {
    if (this.stored !== 'done') return 'off';
    switch (this.phase()) {
      case 'none':
      case 'gone':
        return this.shown.length > 0 ? 'locked' : 'off';
      case 'mislaid':
        return this.mayRetire && this.shown.length === 0 ? 'off' : 'locked';
      case 'held':
        return this.live ? 'open' : 'locked';
      case 'freed':
      case 'ended':
        return 'off';
      case 'replaced':
        return 'locked';
    }
  }

  // Another account's lock is known here, and none of this one's.
  private get stranger(): boolean {
    return flagOf(this.d.accountId) === null && knowsOther(this.d.accountId);
  }

  private get live(): boolean {
    const { me, until } = this;
    return me !== null && until !== null && this.now() < until && mayUse(me, this.signIn);
  }

  private async refresh(): Promise<void> {
    const { chain, me } = this;
    let until: number | null = null;
    if (chain !== null && me !== null)
      try {
        until = (await verifyPass(chain.state, me.pass, this.now())).notAfter;
      } catch {
        // Whatever is wrong with it, it opens nothing, and a touch makes the next one.
      }
    if (chain !== null) await this.names.open(chain, this.pending);
    await this.network.follow();
    if (this.over) return;
    this.until = until;
    if (this.reader.isBehind) this.reload();
    else if (chain !== null) this.reader.keepUp(chain);
    if (me === null && (this.phase() === 'held' || this.shown.length > 0)) void this.holder().catch(() => {});
    this.draw();
    void this.namesKey.learn();
    const timers = this.d.timers ?? TIMERS;
    timers.clear(this.timer);
    if (until !== null) {
      const ms = Math.min((until - this.now()) * 1000, MAX_TIMER_MS);
      this.timer = timers.set(() => void this.turn(() => this.refresh()), Math.max(ms, 1000));
    }
    this.leftovers.callOld();
  }

  async saw(news: News, marked = false): Promise<void> {
    await this.ready();
    await this.turn(() => this.reader.saw(news, marked));
  }

  review(news: News): void {
    this.reader.review(news);
  }

  private draw(): void {
    const { chain, me } = this;
    const { news } = this.reader;
    const machines = new Map<string, MachineView>();
    for (const id of this.ids('known or answered')) machines.set(id, this.row(id));
    const holding = this.machines.which(HAS_LOCK, ({ where }) => where === 'locked');
    const called = (p: Passkey) =>
      this.live ? { name: this.names.name(p), was: this.names.was(p) } : { name: '', was: '' };
    const inIt =
      chain !== null && this.phase() === 'held'
        ? passkeyViews(chain, this.pending, holding, called, this.live ? me?.pass : undefined)
        : [];
    const passkeys =
      chain !== null && this.phase() === 'held'
        ? withRemoved(chain, this.machines, this.ids('known or listed'), inIt, called)
        : inIt;
    this.snap = {
      kept: this.kept,
      unread: this.stored === 'newer' ? 'newer' : 'storage',
      state: this.state,
      trusted: this.browser.is === 'trusted',
      until: this.phase() === 'held' && this.live ? this.until : null,
      checked: this.checked,
      asking: this.handover.isAsking,
      passkeys,
      pending: this.due !== null && chain !== null ? kindOf(chain, this.due) : null,
      lost: this.lost,
      names: {
        waitsFor: this.namesKey.waitsFor,
        away: this.phase() === 'held' && this.namesKey.nameless ? this.namesKey.whoHasNames : null,
      },
      offer: this.offers.passkeyOffer,
      account: this.stranger,
      mayRetire: this.mayRetire,
      awaits: this.wanted('listed').length > 0,
      offered: this.d.offered,
      machines,
      news,
      fresh: this.reader.fresh(passkeys),
      reviewing: this.reader.reviewing,
      network: this.network.view,
    };
    for (const fn of [...this.listeners]) fn();
  }

  private ids(of: Of): string[] {
    return this.machines.which(everyOne(of), () => true);
  }

  private get answeredFor(): [string, Seen][] {
    return this.machines
      .which(ANSWERED_FOR, () => true)
      .flatMap((id): [string, Seen][] => {
        const { heard } = this.machines.at(id);
        return heard === null ? [] : [[id, heard]];
      });
  }

  private losing(chain: Chain, pending: Uint8Array): Promise<void> {
    this.lost = kindOf(chain, pending);
    return this.namesKey.dropLost(chain, pending);
  }

  answered(o: Offer): void {
    this.offers.answered(o);
  }

  private row(machineId: string): MachineView {
    const { pin: m, heard: s } = this.machines.at(machineId);
    const where = this.machines.where(machineId);
    const heard = this.machines.trusted(machineId) ? s?.report.state : undefined;
    const last = m === null || m.at === 0 ? heard : m.state;
    const off = last === 'off';
    const placed = this.machines.placed(machineId);
    const split = m !== null && this.machines.forked(m);
    const pinned = this.network.pinned(machineId);
    return {
      stands: this.word(machineId, where, off),
      off,
      on: last !== undefined && !off,
      behind: ['behind', 'joining', 'fork', 'unreadable', 'unwritable'].includes(placed),
      stuck: ['fork', 'unreadable', 'unwritable'].includes(placed) || this.balks(machineId, placed),
      split,
      unread: !split && placed === 'fork' && m !== null && this.machines.ours(m),
      unwritable: placed === 'unwritable',
      branch: split && m.head !== null && m.branch ? { id: b64(m.head), passkeys: m.branch.passkeys } : null,
      other: where === 'other',
      vouched: m?.vouched === true && this.machines.believed(machineId),
      ...(s !== null && this.machines.believed(machineId) ? s.told : toldIn(undefined)),
      inStep: this.network.hasNewest(machineId),
      pinned: pinned && { keyVersion: pinned.keyVersion, keyId: b64(pinned.keyId) },
    };
  }

  // It was handed what it lacks and did not take it. A gap is only asked for again.
  private balks(machineId: string, placed: Where): boolean {
    const no = this.machines.believed(machineId)
      ? this.machines.at(machineId).heard?.report.refused
      : undefined;
    return ['behind', 'joining'].includes(placed) && no !== undefined && no !== 'gap';
  }

  private word(machineId: string, where: Where, off: boolean): Standing {
    // First: whoever names another key also says who is there, and could hide it so.
    if (where === 'identity') return 'changed';
    if (this.machines.isAway(machineId)) return 'offline';
    const { outdated, answered } = this.machines.at(machineId);
    if (where === 'unknown') return outdated ? 'unlocked' : 'offline';
    if (answered === false) return 'offline';
    return off ? 'unlocked' : 'locked';
  }

  // The lock kept here may be one nobody can open any more, or what was kept of it is gone: a machine has
  // signed that it is off, and none that answers has a lock. One that does not answer may still have it:
  // were that enough to stop this, a person who lost their passkeys could never have Lock again.
  private get mayRetire(): boolean {
    const { chain } = this;
    if (!this.mayBeInForce) return false;
    const off = this.machines.some(MAY_RETIRE, ({ heard, pin }) => {
      if (heard?.report.state !== 'off') return false;
      if (chain === null) return true;
      const had = pin?.lockId ?? null;
      return had !== null && same(had, chain.state.lockId);
    });
    return off && !this.inForce;
  }

  // One of the machines, when it was last asked, said that it has a lock: this one, a newer one, or one
  // it cannot read.
  private get inForce(): boolean {
    const { chain } = this;
    return this.machines.some(IN_FORCE, ({ heard }) => {
      const r = heard?.report;
      if (r === undefined || r.state === 'off') return false;
      // It was away when this lock was turned off, and has yet to be told.
      const old =
        chain !== null &&
        this.phase() !== 'held' &&
        r.lock_id === b64(chain.state.lockId) &&
        r.head !== undefined;
      return !(old && indexOf(chain, decodeBase64Url(r.head ?? '')) >= 0);
    });
  }

  private silence(machineId: string): LockStop {
    return new LockStop(this.machines.at(machineId).outdated ? 'old' : 'silent');
  }

  private stopAt(machineId: string, where: Where): LockStop {
    const { answered, pin } = this.machines.at(machineId);
    if (answered !== true) return this.silence(machineId);
    const named = this.chain?.state.namesKeyId !== undefined;
    if (named && (where === 'behind' || where === 'joining') && pin !== null && !readsNames(pin))
      return new LockStop('old');
    return new LockStop(where === 'locked' ? 'stuck' : STOPS[where]);
  }

  private identity(machineId: string, s: Pick<Seen, 'machineKey' | 'keyVersion'>): MachineIdentity {
    const { cpOrigin, accountId } = this.d;
    return { cpOrigin, accountId, machineId, machineKey: s.machineKey, keyVersion: s.keyVersion };
  }

  private judged(machineId: string, s: Seen | null): Promise<void> {
    return this.turn(async () => {
      try {
        if (s !== null) await this.judge(machineId, s);
      } catch (e) {
        // What it said could not be kept, so what the view has of it is not from now.
        this.machines.setAnswered(machineId, false);
        this.draw();
        throw e;
      }
      // After it was judged: until then the view has what the machine said before.
      this.machines.setAnswered(machineId, s !== null);
      await this.refresh();
    });
  }

  // By the Changes themselves, each signed, and by the head that the machine signed for.
  private async branch(machineId: string, s: Seen, ours: Chain): Promise<KnownMachine['branch']> {
    if (s.report.state !== 'on' || s.report.head === undefined) return undefined;
    const head = decodeBase64Url(s.report.head);
    const chain = s.from === 0 ? await this.open(s) : null;
    if (chain !== null && same(headOf(chain), head)) {
      const at = chain.heads.findIndex((h, i) => !same(h, ours.heads[i] ?? h));
      const first = chain.heads[at];
      return first && { passkeys: chain.state.passkeys, at, head: first };
    }
    const was = this.machines.at(machineId).pin;
    return was?.head != null && same(was.head, head) ? was.branch : undefined;
  }

  private async judge(machineId: string, s: Seen): Promise<void> {
    if (this.over) return;
    const r = s.report;
    this.machines.hear(machineId, s);
    const ours = this.chain;
    if (ours === null) {
      const chain = await this.open(s);
      if (r.state === 'off') {
        this.machines.show(machineId, s, null);
        if (chain?.state.locked === false) this.leftovers.showedOff(chain);
      } else if (chain?.state.locked) {
        this.machines.show(machineId, s, chain.state.lockId);
        this.offer(chain);
      }
      this.shown = this.shown.filter((c) => this.machines.shows(c.state.lockId));
      if (
        this.machines.believed(machineId) ||
        (this.phase() === 'mislaid' && this.machines.trusted(machineId))
      )
        await this.keep(this.asReported(machineId, s));
      return;
    }
    if (!this.machines.trusted(machineId)) return;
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
    if (theirs !== null) await this.follow(ours, theirs);
    const branch = theirs === null ? await this.branch(machineId, s, ours) : undefined;
    await this.keep({ ...this.asReported(machineId, s), branch });
    await this.network.hear(s);
  }

  // A machine this browser believes stands at theirs: the only way the chain kept here gets longer.
  private async follow(ours: OwnChain, theirs: Chain): Promise<void> {
    const { store, accountId } = this.d;
    const { pending } = this;
    let next: OwnChain;
    let mine: Me | undefined;
    if (pending !== null) {
      const s = await settle(ours, pending, theirs);
      if (s.what === 'send') return;
      next = s.chain;
      if (s.what === 'taken') {
        if (this.me !== null && hasPass(pending)) {
          const me = passFor(this.me, pending, this.signIn);
          // A later Change may have ended every pass, this one too. Where that cannot be found out it is
          // not kept, and its Change is settled all the same.
          const on = next.state;
          const may = me !== null && (await mayKeep(me, on, this.now(), this.signInNow).catch(() => false));
          if (may) mine = me;
        }
        if (!next.state.locked) keepOffAt(next.state.lockId, this.now());
      }
      if (s.what === 'lost') await this.losing(ours, pending);
    } else if (compare(ours, theirs) === 'ahead') {
      next = await extend(ours, theirs.changes.slice(ours.changes.length));
    } else return;
    // Kept before this page goes by it, so that no Change is ever made on a state that is not in the
    // store. The history first: a Change still pending that it holds is dropped by the next page.
    const { first, genesis, changes, state } = next;
    const longer: KeptChain = { account: accountId, lockId: state.lockId, first, genesis, changes };
    if (sameHistory(await store.keepChain(longer, mine), longer)) {
      this.chain = next;
      this.pending = null;
      await this.use(await store.me(accountId));
      if (pending !== null) await store.dropPending(accountId, pending);
    } else {
      // Another tab was further, or has another lock by now. This page goes by that, or the next Change made
      // here would be on a state that is over already.
      await this.load();
      if (mine !== undefined && !this.live && mayUse(mine, this.signInNow())) await this.keepPass(mine);
    }
    if (this.chain?.state.locked === false) setFlag(accountId, 'over');
  }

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

  private asReported(machineId: string, s: Seen): KnownMachine {
    const { state, key, lock_id, head, reads, names_key, roster_seq: seq, roster_head } = s.report;
    const { pin } = this.machines.at(machineId);
    // Silence on its list is not "none". While its lock is on, what it signed before stands: it takes no older one.
    const was = state === 'on' ? pin?.roster : undefined;
    const roster =
      seq === undefined
        ? was
        : { seq, head: roster_head === undefined ? null : decodeBase64Url(roster_head) };
    return {
      account: this.d.accountId,
      machineId,
      machineKey: s.machineKey,
      keyVersion: s.keyVersion,
      lockKey: decodeBase64Url(key),
      state,
      lockId: lock_id === undefined ? (pin?.lockId ?? null) : decodeBase64Url(lock_id),
      head: head === undefined ? null : decodeBase64Url(head),
      at: s.at,
      reads,
      named: names_key !== undefined,
      ...(roster !== undefined && { roster }),
    };
  }

  private async keep(m: KnownMachine): Promise<void> {
    const was = this.machines.at(m.machineId).pin?.lockKey ?? null;
    this.machines.pin(await this.d.store.keepMachine(m));
    this.tellRenewed(m, was);
  }

  // It makes its lock key from its secret, so a new one means a new secret.
  private tellRenewed(m: KnownMachine, was: Uint8Array | null): void {
    if (m.lockKey !== null && (was === null || !same(was, m.lockKey))) this.d.renewed?.(m.machineId);
  }

  private get isIn(): boolean {
    return this.signInNow()?.outs === this.outs;
  }

  // Signed out meanwhile, here or in another page: nothing of what was under way is written any more.
  private stillIn(): void {
    if (!this.isIn) throw new LockStop('storage');
  }

  private async ready(): Promise<void> {
    await this.loaded;
    await this.last;
    if (this.over) throw new LockStop('refused');
    if (isUnread(this.stored)) throw new LockStop(this.stored);
    if (this.stranger) throw new LockStop('account');
  }

  async machine(machineId: string, named: HostKey | null, guest = false): Promise<KnownMachine | null> {
    await this.ready();
    if (knewAny()) {
      // The owner's own machine offered as somebody else's, or as another account's: the way round a pin.
      const all = await this.d.store.anyones(machineId);
      if (guest ? all.length > 0 : all.some((m) => m.account !== this.d.accountId))
        throw new LockStop('owner');
    }
    if (guest || !this.mayBeInForce) return null;
    const isNamed = (m: KnownMachine) =>
      named === null ||
      (named.key_version === m.keyVersion && same(decodeBase64Url(named.pub), m.machineKey));
    let m = this.machines.at(machineId).pin;
    if (m !== null && !isNamed(m)) throw new LockStop('identity');
    if (m === null || m.lockKey === null) {
      if ((await this.handover.consult(machineId)) === null) {
        if (!this.machines.at(machineId).outdated) throw new LockStop('silent');
        // It is opened as without Lock. Were it said of one that is locked, that one lets nobody in.
        if (m === null && named === null) return null;
        if (m === null && named !== null)
          await this.keep(this.fresh(machineId, decodeBase64Url(named.pub), named.key_version));
      }
      m = this.machines.at(machineId).pin;
      if (this.phase() === 'mislaid' && this.shown.length > 0) throw new LockStop('unlock');
      if (m === null || !isNamed(m) || this.machines.where(machineId) === 'identity')
        throw new LockStop('identity');
    }
    if (!this.live && m.state !== 'off') throw new LockStop('unlock');
    return m;
  }

  private async show(
    machineId: string,
    message: (b: Binding) => Promise<Uint8Array>,
    by?: Opens,
  ): Promise<string | undefined> {
    await this.ready();
    const { chain, me } = this;
    if (chain === null || this.phase() !== 'held')
      return this.d.offered || knewLock(this.d.accountId) ? NOTHING : undefined;
    const m = this.machines.at(machineId).pin;
    if (m === null || m.lockKey === null || me === null || !this.live) return NOTHING;
    const { chain: on, me: mine } = by ?? { chain, me };
    if (!mayUse(mine, this.signIn)) return NOTHING;
    // Another lock took its place meanwhile.
    if (!same(on.state.lockId, chain.state.lockId)) return NOTHING;
    const at: Machine = this.identity(machineId, m);
    const head = headOf(on);
    const sig = await signProof(
      mine.key,
      await message({ ...at, head, pass: decodeSigned(mine.pass).statement }),
    );
    const to = { cpOrigin: this.d.cpOrigin, machineId, keyVersion: m.keyVersion };
    const plain = concat(Uint8Array.of(1), head, sig, mine.pass);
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
    return this.show(machineId, (b) => operationMessage({ ...b, ...a }), this.starting.get(a.key));
  }

  secret(machineId: string, epk: Uint8Array): Promise<string | undefined> {
    return this.show(machineId, async (b) =>
      secretMessage({ ...b, requestHash: await secretRequestHash(epk) }),
    );
  }

  async heed(machineId: string, code: LockCode): Promise<void> {
    await this.ready();
    const said = await this.handover.consult(machineId);
    if (said === null) throw this.silence(machineId);
    if (this.chain === null) {
      if (said.report.state === 'off' && this.machines.trusted(machineId)) return;
      throw new LockStop(this.shown.length > 0 ? 'unlock' : 'refused');
    }
    const stands = await this.brought(machineId);
    // Off, by its own word: it refused for something else, or was turned off a moment ago.
    if (stands === 'never' || stands === 'unlocked') return;
    if (stands !== 'locked') throw this.stopAt(machineId, stands);
    if (!this.live) throw new LockStop('unlock');
    if (code === 'clock') throw new LockStop('clock');
  }

  // Where the machine stands once it was given what it lacks.
  private brought(machineId: string): Promise<Where> {
    return this.handover.inTurn(machineId, () => this.bring(machineId));
  }

  private async bring(machineId: string): Promise<Where> {
    const stands = this.machines.where(machineId);
    if (stands === 'behind' || stands === 'joining' || (this.pending !== null && stands === 'locked'))
      await this.handover.handOver(machineId, () => this.lacking(machineId));
    await this.giveNames(machineId);
    await this.giveNetwork(machineId);
    return this.machines.where(machineId);
  }

  private async giveNetwork(machineId: string): Promise<void> {
    const m = this.machines.at(machineId).pin;
    const { signed } = this.network;
    if (!hasLockKey(m) || signed === null || !this.network.lacks(machineId)) return;
    const take = { head: b64(m.head ?? NONE), changes: [], roster: b64(signed) };
    await this.handover.ask(machineId, { lockKey: m.lockKey, keyVersion: m.keyVersion, take });
  }

  // Alone, once the machine has signed that it is on at this very state. It never goes with what turns Lock
  // on: that is sealed to a secret from before, which the control plane may have been given.
  private async giveNames(machineId: string): Promise<void> {
    const m = this.machines.at(machineId).pin;
    if (m === null || m.lockKey === null || !this.namesKey.lacksNames(machineId)) return;
    const key = this.chain === null ? null : this.names.key(this.chain.state);
    if (key === null) return;
    const take = { head: b64(m.head ?? NONE), changes: [], names_key: b64(key) };
    await this.handover.ask(machineId, { lockKey: m.lockKey, keyVersion: m.keyVersion, take });
  }

  private async lacking(machineId: string): Promise<Lacking | null> {
    const { chain, pending } = this;
    const { pin: m, heard } = this.machines.at(machineId);
    if (chain === null || !hasLockKey(m) || !this.machines.believed(machineId)) return null;
    // Out of a lock that is over first, or it can take no other.
    const old = this.machines.old(m);
    const whole = old ?? (pending === null ? chain : await extend<Chain>(chain, [pending]));
    // It takes none that lacks the head it has, or was added with.
    const at = indexOf(whole, m.head);
    // It was added with this lock and has no more than its ID yet.
    const none = m.state === 'joining' && heard?.report.seq === undefined;
    if (at < 0 || (at === whole.changes.length && !none)) return null;
    this.noteGiven(m);
    return { to: m, whole, at: none ? null : at };
  }

  // Made ahead where a touch is likely: it has to follow the press at once. A key goes with its pass: the
  // history holds passes too, and one of 30 days there would open for whoever has the key.
  private holder(): Promise<Mine> {
    if (this.me !== null && mayUse(this.me, this.signIn)) return Promise.resolve(this.me);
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
    if (isUnread(this.stored)) throw new LockStop(this.stored);
    if (this.over) throw new LockStop('storage');
  }

  // Before the touch, for it is what the passkey signs.
  private termsOrStop(mine: Mine): Terms {
    const { accountId, cpOrigin: origin } = this.d;
    return { mine, who: { accountId, browserKey: mine.browserKey, origin }, term: this.term() };
  }

  async unlock(k: Pick<Passkeys, 'touch'>, machineId?: string): Promise<Outcome> {
    await this.readable();
    let other = await this.otherLock(machineId);
    // No passkey signs for a lock that only this browser remembers: each machine may have gone on since and
    // refuse the pass, and whoever keeps their answers back would choose what is signed for. Asked here
    // only where nobody was before the press, for a wait can cost the press its dialog.
    if (other === null && this.unheard) {
      await this.hear(() => !this.unheard);
      if (this.unheard) return 'no-machine';
      other = await this.otherLock(machineId);
    }
    const { chain } = this;
    const target = other ?? (chain === null ? this.shown[0] : undefined);
    if (target === undefined && this.phase() !== 'held') return 'no-machine';
    const over = chain?.state.lockId ?? null;
    const terms = this.termsOrStop(await this.holder());
    const { signIn } = this;
    const by: Awaited<ReturnType<Touch>>[] = [];
    const touch: Touch = async (o) => {
      const a = await k.touch(o);
      by.push(a);
      return a;
    };
    const outcome = await attempt(async () => {
      if (target !== undefined) await this.goOver(target, over, terms, signIn, touch);
      else if (chain !== null) await this.passAnew(chain, terms, signIn, touch);
    });
    if (outcome === 'done') {
      await this.turn(() => this.judgeAll());
      // A Change that ended every pass arrived while the person was touching.
      if (!this.live) return 'needs-unlock';
      this.offers.openedBy(by[0]).catch(() => {});
    }
    // Perhaps this one was made up, and the next is the owner's. A device that holds none of the passkeys
    // asked for offers nothing, which reads as declined.
    if (['other-passkey', 'removed', 'declined'].includes(outcome) && other === null && target !== undefined)
      this.shown = [...this.shown.filter((c) => c !== target), target];
    this.unsaid = outcome === 'again';
    const asked = (target ?? chain)?.state.passkeys;
    return outcome === 'declined' && asked?.every((p) => staysPut(p) && !this.isHere(p))
      ? 'elsewhere'
      : outcome;
  }

  private get unheard(): boolean {
    return this.chain === null ? this.shown.length === 0 : this.phase() === 'held' && !this.checked;
  }

  // over: the lock kept here at the press.
  private async goOver(
    target: Chain,
    over: Uint8Array | null,
    { mine, who, term }: Terms,
    signIn: SignIn,
    touch: Touch,
  ): Promise<void> {
    const joined = await join(target, who, term, touch, this.unsaid);
    const me = passFor(mine, joined.pass, signIn);
    await saved(() => this.turn(() => this.adopt(joined.chain, me, over)));
  }

  private async passAnew(
    chain: OwnChain,
    { mine, who, term }: Terms,
    signIn: SignIn,
    touch: Touch,
  ): Promise<void> {
    const pass = await newPass(chain, who, term, touch);
    await saved(() => this.turn(() => this.keepPass(passFor(mine, pass, signIn))));
  }

  private isHere(p: Passkey): boolean {
    if (madeHere(p.credentialId)) return true;
    try {
      return this.me !== null && same(decodeSigned(this.me.pass).credentialId, p.credentialId);
    } catch (e) {
      if (e instanceof LockError) return false;
      throw e;
    }
  }

  // The lock to go over to: that of this machine, where it has another than the one kept here, or that of
  // any where the one kept here is over, or no machine known here has it any more.
  private async otherLock(machineId?: string): Promise<Chain | null> {
    const ours =
      this.phase() === 'held' &&
      this.machines.some(STILL_OURS, ({ where, pin }) => pin?.state !== 'off' && where !== 'other');
    const ids = machineId !== undefined ? [machineId] : ours ? [] : this.ids('known');
    for (const id of ids) {
      if (this.chain === null || this.machines.where(id) !== 'other') continue;
      // What it said while this browser held another chain is only what came after that one's.
      if (this.machines.at(id).heard?.report.first === undefined) await this.handover.consult(id);
      const s = this.machines.at(id).heard;
      const chain = s !== null && this.machines.where(id) === 'other' ? await this.open(s) : null;
      if (chain?.state.locked) return chain;
    }
    return null;
  }

  // Not one that is over already: another tab may have put a good one there. Where another tab has taken the
  // history further, what it kept beside it stands, unless this one is good there too.
  // before: for a pass that came with a Change, the chain this one was made on.
  private async keepPass(me: Me | null, before?: OwnChain, again = true): Promise<void> {
    const on = before ?? this.chain;
    this.spare = null;
    if (me === null || on === null) return;
    if (!(await mayKeep(me, before ? null : on.state, this.now(), () => this.signIn))) return;
    this.stillIn();
    const { store, accountId } = this.d;
    if (await store.keepMe(accountId, me, { lockId: on.state.lockId, changes: on.changes })) this.me = me;
    else if (again && !before) {
      await this.load();
      await this.keepPass(me, undefined, false);
    }
  }

  // Only for a chain that a touch has just shown to be the owner's, or that was just made. Pins stay. False
  // where another tab was first with another lock, which then stands.
  // over: the lock kept here when the person was asked. Another tab may have made or joined one during the
  // touch, and this page may know of it by now.
  private async adopt(chain: OwnChain, me: Me | null, over: Uint8Array | null): Promise<boolean> {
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
    this.machines.showNone();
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
    await this.keepPass(me);
    return true;
  }

  private get checked(): boolean {
    return this.machines.some(CHECKED, () => true);
  }

  private async hear(enough: () => boolean): Promise<void> {
    const all = this.ids('known or online').map((id) => this.handover.consult(id));
    await new Promise<void>((resolve, reject) => {
      for (const p of all)
        void p.then(
          () => enough() && resolve(),
          () => {},
        );
      Promise.all(all).then(() => resolve(), reject);
    });
  }

  // What was reported before this browser could tell what to make of it.
  private async judgeAll(): Promise<void> {
    for (const [id, s] of this.answeredFor) await this.judge(id, s);
    await this.refresh();
  }

  async turnOn(
    k: Passkeys,
    name: string,
    machines: readonly MachineSummary[],
    created: (again: (called?: string) => void, passkey: Passkey) => void,
  ): Promise<Exclude<Outcome, 'done'> | TurnedOn> {
    await this.ready();
    if (this.locked) return 'locked';
    const there = machines.filter((m) => m.online).map((m) => m.machine_id);
    if (there.length === 0) return 'no-machine';
    this.newEnough(there);
    const flag = flagOf(this.d.accountId);
    if (this.begun === null) {
      const outcome = await this.makePasskey(k, name);
      if (outcome !== 'done') return outcome;
    }
    const { begun } = this;
    if (begun === null) return 'no-machine';
    if ((await this.lookAgain(there)) !== 'none') return this.locked ? 'locked' : 'no-machine';
    this.newEnough(there);
    const mine = await this.holder();
    const called = await new Promise<string>((resolve) => created((c = '') => resolve(c), begun.passkey));
    // Another tab may have been first meanwhile.
    if (this.locked || flagOf(this.d.accountId) !== flag) return 'locked';
    // Or another page told the password manager that the passkey opens nothing.
    if (!this.leftovers.sign(begun.passkey.credentialId)) {
      this.begun = null;
      return 'lost';
    }
    const over = this.chain?.state.lockId ?? null;
    const terms = this.termsOrStop(mine);
    const { signIn } = this;
    let isOurs = true;
    let handed = false;
    const outcome = await attempt(async () => {
      const made = await this.signAndClearBegun(begun, called, terms, k.touch);
      handed = true;
      const me = passFor(mine, made.chain.first, signIn);
      isOurs = await saved(() => this.keepLock(made, begun, me, over));
    });
    // What was signed, if anything, never left this page.
    if (!handed) this.leftovers.unsign(begun.passkey.credentialId);
    if (outcome !== 'done') return outcome;
    if (!isOurs) {
      const { lockId } = begun.lock;
      await this.names.drop({ lockId, namesKeyId: await namesKeyId(lockId, begun.namesKey) });
      return 'locked';
    }
    return this.lockAll(there, machines);
  }

  private async makePasskey(k: Pick<Passkeys, 'create'>, name: string): Promise<Outcome> {
    const { rpId } = this.d;
    const lock = await newLock();
    const { lockId } = lock;
    return making(async () => {
      const made = await k.create(
        createOptions({ rpId, lockId, name, existing: [], where: this.keptWhere(false) }),
      );
      await this.leftovers.holdNew(new Uint8Array(made.rawId), lockId);
      this.begun = { lock, passkey: createdPasskey(made, this.now()), namesKey: newNamesKey() };
    });
  }

  // Before anything is signed: a second lock beside a first would shut one of them out. Accident A6: while a
  // lock is on here, also those that said nothing a moment ago are waited for again.
  private lookAgain(there: readonly string[]): Promise<'none' | 'locked' | 'silent'> {
    return this.lookAt(this.phase() === 'held' ? there : this.notSilent(there));
  }

  private async signAndClearBegun(
    { lock, passkey, namesKey }: Begun,
    called: string,
    { who, term }: Terms,
    touch: Touch,
  ): Promise<NewLock> {
    const { accountId, rpId, cpOrigin } = this.d;
    const { lockId } = lock;
    const pass = passUnder({ lockId, accountId, epoch: lockId }, who, term);
    const sealedName = called === '' ? NONE : await sealLabel(lockId, namesKey, passkey, called);
    const id = await namesKeyId(lockId, namesKey);
    const passkeys = [{ ...passkey, sealedName }];
    const state = { lockId, accountId, rpId, origins: [cpOrigin], passkeys, namesKeyId: id, pass };
    const signed = await begin(state, touch);
    this.begun = null;
    const genesis = await lock.genesis(encodeFirst(state));
    const chain = await loadChain(lockId, { first: signed, genesis, changes: [] });
    await verifyPass(chain.state, signed, this.now());
    return { chain, namesKeyId: id };
  }

  // False where another tab was first with another lock.
  private async keepLock(
    { chain, namesKeyId: id }: NewLock,
    { passkey, namesKey }: Begun,
    me: Me | null,
    over: Uint8Array | null,
  ): Promise<boolean> {
    await this.names.keep(id, namesKey);
    return this.turn(async () => {
      this.leftovers.stillMade(passkey.credentialId);
      await this.reader.renote((n) => withOwn(n, b64(headOf(chain))));
      if (!(await this.adopt(chain, me, over))) return false;
      await this.judgeAll();
      return true;
    });
  }

  private async lockAll(there: readonly string[], machines: readonly MachineSummary[]): Promise<TurnedOn> {
    await Promise.allSettled(there.map((id) => this.lockUp(id, false)));
    // By what each has signed, and not by how the asking went.
    const ids = machines.map((m) => m.machine_id);
    const locked = this.machines.which(upToDate(ids), ({ where }) => where === 'locked');
    return { locked, notLocked: ids.filter((id) => !locked.includes(id)) };
  }

  // A new lock needs a machine that reads its statements. One that answers and does not say so is from before
  // locks had names.
  private newEnough(there: readonly string[]): void {
    const ids = there.filter((id) => !this.machines.at(id).outdated);
    if (!this.machines.some(newEnough(ids), ({ heard }) => heard !== null && readsNames(heard.report)))
      throw new LockStop('old');
  }

  async lockMachine(machineId: string): Promise<void> {
    await this.ready();
    await this.lockUp(machineId, true);
  }

  // ask: false for one that answered a moment ago. What it signs after the start is what counts.
  private async lockUp(machineId: string, ask: boolean): Promise<void> {
    if (this.phase() !== 'held' || !this.live) throw new LockStop('unlock');
    if (ask || this.machines.at(machineId).answered !== true)
      if ((await this.handover.consult(machineId)) === null) throw this.silence(machineId);
    await this.namesKey.vouch(machineId);
    let stands = await this.brought(machineId);
    if (stands === 'never') {
      const m = this.machines.at(machineId).pin;
      if (this.chain?.state.namesKeyId !== undefined && m !== null && !readsNames(m))
        throw new LockStop('old');
      const no = await this.start(machineId);
      // Its answer may be lost: by then the machine has a new secret. What it reports is what counts.
      if ((await this.handover.anew(machineId)) === null) throw new LockStop('silent');
      stands = await this.brought(machineId);
      if (stands === 'never' && no !== null) throw new LockStop(no);
    }
    if (stands !== 'locked') throw this.stopAt(machineId, stands);
  }

  // On the lock as it is at the press: a Change that arrives on the way goes to the machine after, as to any
  // other that is behind. Returns what the machine said against it, if it said so.
  private async start(machineId: string): Promise<Stop | null> {
    const { chain, me } = this;
    const m = this.machines.at(machineId).pin;
    if (chain === null || me === null || !hasLockKey(m)) return null;
    this.noteGiven(m);
    // The first pass brings the lock with it. With any other the machine has to have been given the chain.
    if (chain.changes.length > 0 || !same(me.pass, chain.first)) {
      const lacks = { to: m, whole: chain, at: null };
      const end = await this.handover.handOver(machineId, () => Promise.resolve(lacks));
      if (end !== 'done') return end === 'ended' ? end : null;
    }
    const args = {
      lock_id: b64(chain.state.lockId),
      head: b64(headOf(chain)),
      genesis: b64(chain.genesis),
    };
    const target = { kind: 'machine' as const, id: machineId };
    const key = opKey();
    const doc = { kind: 'lock.start' as const, key, target, args };
    this.starting.set(key, { chain, me });
    const r = await this.d
      .run(machineId, doc)
      .catch((e: unknown) => {
        if (e instanceof OperationUnsettled && e.code === 'rate_limited') throw new LockStop('busy');
        return null;
      })
      .finally(() => this.starting.delete(key));
    // Its answer to a lock that was taken off there, and to one that is on: which, its report tells.
    return r?.ok === false && r.error.code === 'permission_denied' ? 'ended' : null;
  }

  async change(c: Change, k: Pick<Passkeys, 'touch'>, machines: readonly MachineSummary[]): Promise<Outcome> {
    await this.ready();
    if (this.phase() !== 'held') return 'needs-unlock';
    const there = machines.filter((m) => m.online).map((m) => m.machine_id);
    if (this.pending !== null) await this.send(there);
    if (this.pending !== null) return 'pending';
    // On the newest state there is, and only where it can be handed over at once: two Changes made on one
    // state are two branches.
    if (!(await this.newest(there))) return 'no-machine';
    const { chain } = this;
    if (chain === null || this.phase() !== 'held') return 'needs-unlock';
    const terms = this.termsOrStop(await this.holder());
    const names = this.namesFor(chain, machines);
    this.lost = null;
    const added = 'add' in c ? c.add.credentialId : null;
    // Another page told the password manager that it opens nothing.
    if (added !== null && !this.leftovers.sign(added)) return 'lost';
    const it: Making = { chain, added, names, made: NONE, kept: 'over' };
    const outcome = await attempt(async () => {
      const edit = await editOf(chain.state, c, names.key);
      it.made = await newChange(chain, edit, terms.who, terms.term, k.touch);
      const next = headOf(await extend<Chain>(chain, [it.made]));
      await saved(() => this.turn(() => this.keepChange(it, edit.namesKeyId, next, terms.mine)));
    });
    // What was signed, if anything, never left this page.
    if (added !== null && it.kept !== 'kept') this.leftovers.unsign(added);
    return outcome === 'done' ? this.handOn(it, there) : outcome;
  }

  // Before the touch: what a machine is while the passkey dialog is up, nobody has seen.
  private namesFor(chain: OwnChain, machines: readonly MachineSummary[]): NamesOf {
    const begins = chain.state.namesKeyId === undefined && this.namesKey.waitsFor.length === 0;
    const key = begins ? newNamesKey() : this.names.key(chain.state);
    const listed = this.machines.which(
      underLock(machines.filter((m) => m.status !== 'revoked').map((m) => m.machine_id)),
      ({ where }) => ['locked', 'behind', 'joining'].includes(where),
    );
    return { key, begins, listed };
  }

  // Before it goes anywhere: after a reload the same bytes have to be sent again. Its pass is bound to the
  // sign-in of now, as follow() binds it once a machine takes the Change, and not to that of before the touch.
  private async keepChange(
    it: Making,
    namesKeyId: Uint8Array | undefined,
    next: Uint8Array,
    mine: Mine,
  ): Promise<void> {
    const { chain, added, names, made } = it;
    this.stillIn();
    if (added !== null) this.leftovers.stillMade(added);
    await this.reader.renote((n) => withOwn(n, b64(next)));
    const beginsId = names.begins ? namesKeyId : undefined;
    if (beginsId !== undefined && names.key !== null) await this.names.keep(beginsId, names.key);
    const on = { lockId: chain.state.lockId, changes: chain.changes };
    it.kept = await this.d.store.keepPending(this.d.accountId, made, on);
    if (it.kept !== 'kept') return this.load();
    this.pending = made;
    this.spare = null;
    if (beginsId !== undefined) await this.namesKey.beginNames(beginsId, names.listed);
    if (this.me === null && hasPass(made)) await this.keepPass(passFor(mine, made, this.signIn), chain);
    await this.refresh();
  }

  private async handOn({ chain, added, made, kept }: Making, there: readonly string[]): Promise<Outcome> {
    if (kept === 'other') return 'pending';
    // Else another Change arrived during the touch, and no machine can take this one any more.
    if (kept === 'kept') await this.send(there);
    // Another tab may have settled it, so the history says what became of it.
    if (
      (kept === 'kept' && this.pending !== null) ||
      (this.chain !== null && (await holdsChange(this.chain, made)))
    ) {
      if (added !== null && this.leftovers.isHere(added)) this.answered('here');
      return 'done';
    }
    await this.losing(chain, made);
    this.draw();
    return 'lost';
  }

  async signNetwork(
    shown: string | undefined,
    ids: readonly string[],
    k: Pick<Passkeys, 'touch'>,
    machines: readonly MachineSummary[],
  ): Promise<Outcome> {
    await this.ready();
    if (this.phase() !== 'held') return 'needs-unlock';
    const there = machines.filter((m) => m.online).map((m) => m.machine_id);
    if (this.pending !== null) await this.send(there);
    if (this.pending !== null) return 'pending';
    if (!(await this.newest(there))) return 'no-machine';
    const { chain } = this;
    if (chain === null || this.phase() !== 'held') return 'needs-unlock';
    // Another browser signed one since: made from the list of before, this one would undo it unseen.
    if (this.network.place.head !== shown) return 'lost';
    if (this.network.view === null) return 'no-machine';
    if (this.network.next > LAST_SEQ) throw new LockStop('refused');
    const entries = this.network.entries(ids);
    if (entries === null) throw new LockStop('identity');
    let isOurs = false;
    const outcome = await attempt(async () => {
      const signed = await newRoster(chain, this.network.next, entries, k.touch);
      isOurs = await saved(() => this.turn(() => this.addNetwork(chain, signed)));
    });
    if (outcome !== 'done') return outcome;
    if (!isOurs) return 'lost';
    await Promise.allSettled(there.map((id) => this.brought(id)));
    return 'done';
  }

  private async addNetwork(chain: OwnChain, signed: Uint8Array): Promise<boolean> {
    this.stillIn();
    const added = await this.network.add(chain, signed);
    await this.refresh();
    return added;
  }

  // A press waits for none that said nothing a moment ago, unless there is no other.
  private notSilent(there: readonly string[]): readonly string[] {
    const heard = there.filter((id) => this.machines.at(id).answered !== false);
    return heard.length > 0 ? heard : there;
  }

  private async newest(there: readonly string[]): Promise<boolean> {
    // Every one of them, for any may have a Change the others lack.
    const asked = this.notSilent(there);
    await Promise.all(asked.map((id) => this.handover.consult(id)));
    const at = asked.filter((id) => this.machines.at(id).answered === true);
    if (this.machines.some(upToDate(at), ({ where }) => where === 'locked')) return true;
    for (const id of at) if ((await this.brought(id)) === 'locked') return true;
    return false;
  }

  // The pending Change, and whatever else each lacks, to every machine that is there. To one alone first,
  // so that what became of it is known before the others hear of it.
  private async send(there: readonly string[]): Promise<void> {
    const hand = async (id: string) => {
      if ((await this.handover.consult(id)) !== null) await this.brought(id);
    };
    let n = 0;
    while (n < there.length && this.pending !== null) await hand(there[n++] ?? '').catch(() => {});
    await Promise.allSettled(there.slice(n).map(hand));
  }

  async taken(machineId: string): Promise<void> {
    await this.ready();
    const answered = (await this.handover.anew(machineId)) !== null;
    if (answered && this.chain === null) {
      // It lost what it knew, and cannot tell what the machine has.
      if (this.shown.length > 0 || (this.phase() === 'mislaid' && this.machines.where(machineId) !== 'never'))
        throw new LockStop('unlock');
      return;
    }
    if (answered) await this.brought(machineId);
    const there = (): boolean => {
      if (this.over) throw new LockStop('silent');
      if (this.machines.at(machineId).answered !== true || this.due !== null) return false;
      const stands = this.machines.where(machineId);
      if (stands === 'behind' || stands === 'joining' || stands === 'unknown') return false;
      if (this.phase() === 'held' ? stands === 'locked' : stands === 'unlocked' || stands === 'never')
        return true;
      throw this.stopAt(machineId, stands);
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

  private keptWhere(here: boolean): 'here' | 'elsewhere' | undefined {
    if (this.browser.is !== 'trusted') return 'elsewhere';
    return here ? 'here' : undefined;
  }

  newPasskey(name: string, here = false): PublicKeyCredentialCreationOptions {
    if (this.chain === null || this.phase() !== 'held') throw new LockStop('unlock');
    const { lockId, rpId, passkeys } = this.chain.state;
    return createOptions({ rpId, lockId, name, existing: passkeys, where: this.keptWhere(here) });
  }

  async made(credentialId: Uint8Array, here: boolean): Promise<void> {
    if (this.chain === null || this.phase() !== 'held') throw new LockStop('unlock');
    await this.leftovers.hold(credentialId, this.chain.state.lockId, here);
  }

  leave(credentialId: Uint8Array): boolean {
    return this.leftovers.leave(credentialId);
  }

  leaveNew(): void {
    this.begun = null;
    this.leftovers.leaveNew();
  }

  private noteGiven(m: KnownMachine): void {
    this.leftovers.noteGiven(m);
  }

  private sweep(): void {
    this.leftovers.sweep();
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
    if (!this.mayBeInForce) {
      // Without a pin a pane opens it too, as before there was a lock.
      if (this.chain === null || this.machines.at(machineId).pin === null) return null;
      if ((await this.handover.consult(machineId)) === null) throw this.silence(machineId);
      const stands = await this.brought(machineId);
      if (stands === 'unlocked' || stands === 'never') return 'off';
      throw this.stopAt(machineId, stands);
    }
    // What it said in another session will not do: it may have another key to seal to since, or have taken
    // a Change that ended this browser's pass, and the tab could not find out.
    if (!this.machines.believed(machineId)) await this.handover.consult(machineId);
    const m = await this.machine(machineId, null);
    const action = actionFor(resource);
    if (action === null) throw new LockStop('refused');
    if (m === null) return null;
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
    switch (this.phase()) {
      case 'none':
      case 'gone':
        return this.inForce || this.shown.length > 0;
      case 'mislaid':
      case 'held':
        return !this.mayRetire;
      case 'freed':
      case 'ended':
      case 'replaced':
        return this.inForce;
    }
  }

  async look(machines: readonly MachineSummary[], each = false): Promise<'none' | 'locked' | 'silent'> {
    await this.ready();
    const there = machines.filter((m) => m.online).map((m) => m.machine_id);
    this.away(new Set(there));
    if (machines.length > 0 && there.length === 0) return 'silent';
    const said = await this.lookAt(there, each);
    if (said === 'silent' && there.length > 0 && there.every((id) => this.machines.at(id).outdated))
      throw new LockStop('old');
    return said;
  }

  // What the machines have said, and never what this browser remembers.
  private said(answered: boolean): 'none' | 'locked' | 'silent' {
    if (this.inForce) return 'locked';
    if (this.locked) return this.chain === null && this.shown.length > 0 ? 'locked' : 'silent';
    return answered ? 'none' : 'silent';
  }

  private async lookAt(there: readonly string[], each = false): Promise<'none' | 'locked' | 'silent'> {
    const asked = there.map((id) => this.handover.consult(id));
    const one = new Promise<'locked'>((resolve) => {
      asked.forEach((p, i) => {
        p.then((s) => {
          // By this answer itself: another machine's may be from before.
          if (s === null || s.report.state === 'off' || !this.machines.trusted(there[i] ?? '')) return;
          if (this.said(true) === 'locked') resolve('locked');
        }).catch(() => {});
      });
    });
    const all = Promise.all(asked).then((a) => {
      const gaveWord = a.map((s, i) => s !== null && this.machines.trusted(there[i] ?? ''));
      return this.said(heardEnough(gaveWord, each));
    });
    return Promise.race([one, all]);
  }

  private away(there: ReadonlySet<string>): void {
    this.machines.away(there);
    this.draw();
  }

  online(machines: readonly MachineSummary[]): void {
    const up = new Set(machines.filter((m) => m.online).map((m) => m.machine_id));
    const were = this.ids('online');
    this.machines.setOnline(up);
    this.machines.setListed(machines.filter((m) => m.status !== 'revoked').map((m) => m.machine_id));
    const run = async () => {
      await this.loaded;
      if (this.over) return;
      this.away(up);
      const due = (id: string) =>
        !were.includes(id) || this.now() - (this.machines.at(id).askedAt ?? 0) >= AGAIN_S;
      const ids = [...up].filter(due);
      const silent = ids.filter((id) => this.network.isSilent(id));
      await this.send([...new Set([...this.wanted(ids), ...silent])]);
      await this.hark([...up]);
    };
    run().catch(() => {});
  }

  private async hark(up: readonly string[]): Promise<void> {
    if (this.phase() !== 'held') return;
    const since = (at: number | null | undefined) => this.now() - (at ?? 0);
    const due = this.machines.which(
      tellsNews(up),
      ({ id, where, heard }) =>
        ['locked', 'behind'].includes(where) &&
        since(heard?.at) >= NEWS_S &&
        since(this.machines.at(id).askedAt) >= AGAIN_S,
    );
    await Promise.all(due.map((id) => this.handover.consult(id).catch(() => null)));
  }

  // Of the machines that are there: those that have not signed for everything this browser holds signed,
  // those it has heard nothing from since Lock is on, such as one that was off at the time; and all it
  // knows while a Change is on its way, or while a person may press Unlock and none has answered yet.
  private wanted(of: Of): string[] {
    const all = this.due !== null || (this.phase() === 'held' && !this.live && !this.checked);
    const lacks =
      this.chain === null
        ? []
        : this.machines.which(lacking(of, this.phase() === 'held'), ({ where }) =>
            ['behind', 'joining'].includes(where),
          );
    return this.ids(of).filter(
      (id) =>
        (all && this.machines.at(id).pin !== null) ||
        this.namesKey.lacksNames(id) ||
        this.network.lacks(id) ||
        lacks.includes(id),
    );
  }

  forNew(): { id: Uint8Array; head: Uint8Array } | null {
    if (this.phase() === 'held' && this.chain !== null)
      return { id: this.chain.state.lockId, head: headOf(this.chain) };
    // Not read yet is not "no lock".
    if (this.stored !== 'done' || this.state === 'locked') throw new LockStop('unlock');
    return null;
  }

  async added(machineId: string, key: Uint8Array, keyVersion: number): Promise<void> {
    await this.ready();
    if (this.phase() !== 'held') return;
    await this.turn(async () => {
      const { pin } = this.machines.at(machineId);
      if (pin !== null && !holds(pin, { machineKey: key, keyVersion })) throw new LockStop('identity');
      if (pin?.vouched !== true)
        await this.keep({ ...(pin ?? this.fresh(machineId, key, keyVersion)), vouched: true });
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
    lockId: this.machines.at(machineId).pin?.lockId ?? null,
    head: null,
    at: 0,
  });

  async trust(machineId: string, code: string): Promise<boolean> {
    await this.ready();
    const s = await this.handover.consult(machineId);
    if (s === null) throw this.silence(machineId);
    const plain = (x: string) => x.toUpperCase().replace(/[^A-Z2-7]/g, '');
    if (plain(code) !== plain(await humanFingerprint(s.machineKey))) return false;
    if (this.machines.believed(machineId)) await this.namesKey.vouch(machineId);
    else await this.repin(machineId, s);
    void this.giveNames(machineId).catch(() => {});
    return true;
  }

  private async repin(machineId: string, s: Seen): Promise<void> {
    await this.turn(async () => {
      this.stillIn();
      const m = this.fresh(machineId, s.machineKey, s.keyVersion);
      // The code was read off the machine itself, which is better than whatever was the reason for the pin.
      await this.d.store.dropMachine(this.d.accountId, machineId);
      await this.keep({ ...m, vouched: true });
      await this.judge(machineId, s);
      await this.refresh();
    });
  }

  async forget(machineId: string): Promise<void> {
    await this.ready();
    await this.turn(async () => {
      if (this.machines.at(machineId).pin !== null)
        await this.d.store.dropMachine(this.d.accountId, machineId);
      this.machines.forget(machineId);
      this.shown = this.shown.filter((c) => this.machines.shows(c.state.lockId));
      this.draw();
    });
  }

  async accept(): Promise<void> {
    if (flagOf(this.d.accountId) === null) setFlag(this.d.accountId, 'accepted');
    this.draw();
  }
}
