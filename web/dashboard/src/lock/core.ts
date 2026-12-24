// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The one class behind the interface in keeper.ts. Whatever is said of a machine's lock comes in through
// ask(), and judge() alone makes something of it: first whose key signed it, then the history, and only
// then what is kept, shown or handed on.

import { decodeBase64Url, encodeBase64Url, humanFingerprint, permitHash } from '@lem/runtime/lem-protocol.js';
import { OperationUnsettled, TIMERS } from '@/api/operations';
import type { HostKey, LockCode, LockReport, LockTake, MachineSummary } from '@/api/types';
import { opKey } from '@/lib/ids';
import { secretRequestHash } from '@/machine/operate';
import { askLock, OUTDATED, type Hand } from './ask';
import { sealBox } from './box';
import { compare, extend, loadChain, newLock, openChain, settle, type Chain, type OwnChain } from './chain';
import {
  attempt,
  changeIn,
  editOf,
  hasPass,
  holdsChange,
  kindOf,
  madeOn,
  making,
  passkeysAt,
  passkeyViews,
  saved,
} from './changes';
import { concat, LockError, same } from './codec';
import { namesKeyId, newNamesKey, openNamesKey, sealLabel } from './label';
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
import {
  allMade,
  dropMade,
  holdMade,
  madeFor,
  named,
  nameOf,
  noteMade,
  othersMade,
  whenNoneHeld,
} from './made';
import {
  withOwn,
  newsOf,
  noted,
  parseNote,
  readNote,
  saw,
  watchNote,
  writeNote,
  type News,
  type Note,
} from './news';
import { mayOffer, type Place } from './offer';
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
import { sameKey, verifyPass } from './state';
import { encodeFirst, passIn, type Passkey } from './statements';
import {
  flagOf,
  hasAnswered,
  keepAnswer,
  knewAny,
  knewLock,
  keepOffAt,
  knowsOther,
  offAt,
  sameHistory,
  setFlag,
  signOuts,
  type KeptChain,
  type KnownMachine,
  type Me,
  type Offer,
} from './store';
import { actionFor, NOTHING, writeHandover, type ConnectionAsk } from './tab';
import { joined, sharesIn } from './report';
import { begin, join, newChange, newPass, type Touch } from './touch';
import { madeHere } from './transports';
import { boundTo, mayUse, noteTrust, passEnd, trustNow, type BrowserTrust, type Term } from './trust';
import { delegate, type MachineIdentity } from './vouch';

// Passes are dated back by this, for a browser whose clock is a little fast.
const BACK_S = 5 * 60;
const MAX_TIMER_MS = 0x7fffffff;
// The Changes of one hand-over, as text. All of it is sealed and written as text once more, and has to
// stay below what a request may be.
const MAX_PART = 32_000;
const MAX_PART_CHANGES = 64;
// No chain is longer than this many parts, whatever they are made up of.
const MAX_PARTS = 1300;
// A machine that is there and still lacks a Change is asked again no sooner, in seconds.
const AGAIN_S = 30;
// A machine that was not heard for this long is asked what other browsers did.
const NEWS_S = 60 * 60;

// Where a machine stands beside the lock kept here, which decides what it is handed and what stops a pane.
// A person sees three words of it.
type Where =
  // At the very state this browser holds.
  | 'locked'
  | 'behind'
  | 'joining'
  // Nothing from here can bring it along: it took other Changes, or has a lock that was given up here.
  | 'fork'
  | 'other'
  // It says that it is off, and never had this lock, or had it and has it no more.
  | 'never'
  | 'unlocked'
  | 'unreadable'
  | 'unwritable'
  // It last answered under another key than the one it is known by.
  | 'identity'
  | 'unknown';

// A machine's last report, put together from its parts, and the key that signed every one of them.
interface Seen {
  machineKey: Uint8Array;
  keyVersion: number;
  report: LockReport;
  // What comes after the state number it was asked from.
  changes: Uint8Array[];
  from: number;
  at: number;
  // Made once for each report, so that a new one can be told from the last.
  told: ReturnType<typeof sharesIn>;
}

// A passkey made for a lock that has not begun: the second touch did not come.
interface Begun {
  lock: Awaited<ReturnType<typeof newLock>>;
  passkey: Passkey;
  namesKey: Uint8Array;
}

// A passkey made on this page, until the person is done with it.
interface Making {
  lockId: Uint8Array;
  here: boolean;
  // Its note is in this browser's storage, and is gone only where another page took it for a leftover.
  noted: boolean;
  // How many signed statements may have it in.
  signed: number;
  letGo: () => Promise<void>;
}

type Mine = Pick<Me, 'key' | 'browserKey'>;

const NONE = new Uint8Array();
const headOf = (c: Chain): Uint8Array => c.heads.at(-1) ?? NONE;
const indexOf = (c: Chain, head: Uint8Array | null): number =>
  head === null ? -1 : c.heads.findIndex((h) => same(h, head));
const b64 = encodeBase64Url;
const keepsNot = (set: readonly Passkey[], p: Pick<Passkey, 'credentialId'>) =>
  !set.some((q) => same(p.credentialId, q.credentialId));
// A Change can give an ID that was in the lock another key, and then it is another passkey.
const lacks = (set: readonly Passkey[], p: Passkey) => !set.some((q) => sameKey(p, q));

// The first version of Lock's statements that has names, and how a machine says that it reads it.
const NAMES = 2;
const readsNames = (m: Pick<KnownMachine, 'reads'>): boolean => (m.reads ?? 0) >= NAMES;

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
  private readonly known = new Map<string, KnownMachine>();
  private readonly seen = new Map<string, Seen>();
  // Whether each answered when it was last asked.
  private readonly answers = new Map<string, boolean>();
  // Locks that machines showed a browser that holds none. The control plane can make one with the owner's
  // passkey in it, so each is what to ask the passkey about and nothing more. First the one to ask about.
  private shown: Chain[] = [];
  // Which of them each machine showed last, by the key it signed with: a machine has one lock at a time.
  private readonly showed = new Map<string, Uint8Array>();
  private begun: Begun | null = null;
  // The passkey that turnOn() made last, until the person is done with it.
  private turning: Uint8Array | null = null;
  // The last passkey did not show which lock it is of, so the next press asks for any: it then has to say.
  private unsaid = false;
  // The passkeys and the locks the password manager was told of.
  private readonly told = new Set<string>();
  // Locks that a machine showed as turned off by one of their own passkeys, to a browser that held none.
  private readonly turnedOff = new Map<string, Chain>();
  private readonly making = new Map<string, Making>();
  private sweeps: Promise<void> = Promise.resolve();
  private readonly left = new Set<string>();
  // What opened the lock on this page last.
  private opened: (NonNullable<Place['by']> & { lockId: Uint8Array; makesHere: boolean }) | null = null;
  // The offers that were answered on this page, for a storage that keeps nothing.
  private readonly refused = new Set<string>();
  private readonly asking = new Map<string, Promise<Seen | null>>();
  private readonly bringing = new Map<string, Promise<unknown>>();
  // Every machine on the page's list, there or not.
  private listed: ReadonlySet<string> | null = null;
  // Those the control plane says are too old for Lock. That is its word, so it names a row and explains why
  // nothing was signed, and decides nothing.
  private readonly outdated = new Set<string>();
  // When each was last asked, and which the control plane last called online.
  private readonly asked = new Map<string, number>();
  private up: ReadonlySet<string> | null = null;
  // The store has been read, or there was nothing in it to read.
  private hasRead = false;
  private unread: LockView['unread'] | null = null;
  private loaded: Promise<void>;
  // One at a time: whatever reads the chain or the pass and then writes it.
  private last: Promise<unknown> = Promise.resolve();
  private spare: Promise<Mine> | null = null;
  private readonly names: PasskeyNames;
  private learning = false;
  // The answers that a machine's secret did not open, so that it is not asked for once more for the same.
  private readonly shut = new Set<string>();
  private timer: unknown;
  private over = false;
  private readonly outs = signOuts();
  private readonly unwatch: (() => void)[];
  // The note, and the text in the store it goes with: another text there is another tab's.
  private note: Note | null = null;
  private noteText: string | null = null;
  private marked: readonly string[] = [];
  private reviewing: News | null = null;
  // The machines' secrets kept while the person trusted this browser, or before they said, have yet to go.
  private secretsToGo: boolean;

  constructor(private readonly d: KeeperDeps) {
    this.names = new PasskeyNames(d.names);
    this.secretsToGo = noteTrust(d.accountId, d.trust.now());
    this.hasRead = !knewLock(d.accountId);
    this.snap = { ...OFF, offered: d.offered, kept: this.kept, account: this.stranger };
    this.loaded = this.load();
    const reload = () => this.reload();
    this.unwatch = [
      d.store.watch(reload),
      watchNote(d.accountId, reload),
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
    // After what is being written: until then no other page may take one of them for a leftover.
    const making = [...this.making.values()];
    void this.turn(async () => making.forEach((m) => void m.letGo()));
    this.making.clear();
    for (const fn of this.unwatch) fn();
    (this.d.timers ?? TIMERS).clear(this.timer);
    this.chain = this.me = this.pending = this.begun = this.spare = null;
    this.until = null;
    this.shown = [];
    this.showed.clear();
    this.known.clear();
    this.seen.clear();
    this.note = this.reviewing = null;
    this.snap = { ...OFF, offered: this.d.offered, kept: 'loading' };
    for (const fn of [...this.listeners]) fn();
  }

  private get browser(): BrowserTrust {
    return trustNow(this.d.accountId, this.d.trust.now());
  }

  // Fixed before the touch, for it is what the passkey signs.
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
        if (!(await holdsChange(chain, waiting))) await this.losing(chain, waiting);
        await store.dropPending(accountId, waiting);
        pending = null;
      }
      if (this.over) return;
      this.chain = chain;
      this.me = await this.usable(me);
      this.pending = pending;
      this.ended = old;
      if (this.note === null || text !== this.noteText) this.note = parseNote(text);
      this.known.clear();
      for (const m of machines) this.known.set(m.machineId, m);
      if (this.secretsToGo) for (const id of this.known.keys()) this.d.untrusted?.(id);
      this.secretsToGo = false;
      this.unread = null;
    } catch (e) {
      this.unread = e instanceof LockError && e.code === 'newer' ? 'newer' : 'storage';
    }
    this.noteText = text;
    this.hasRead = true;
    await this.refresh();
  }

  private async usable(me: Me | null): Promise<Me | null> {
    if (me === null || me.outs !== this.outs) return null;
    if (mayUse(me, this.browser)) return me;
    // Where it cannot be deleted it still opens nothing.
    await this.d.store.dropMe(this.d.accountId, me).catch(() => {});
    return null;
  }

  // A lock is in force, as far as this browser knows.
  private get on(): boolean {
    return this.chain?.state.locked === true && !this.freed;
  }

  // Each machine known here last signed that it is off, and one of them had this lock: it was taken off at the
  // machines themselves, which no Change tells. One that is only silent goes by what it signed last.
  private get freed(): boolean {
    const all = [...this.known.values()].map((m) => this.placed(m));
    return all.includes('unlocked') && all.every((w) => w === 'unlocked' || w === 'never');
  }

  // A Change for a lock that is over goes to no machine any more.
  private get due(): Uint8Array | null {
    return this.on ? this.pending : null;
  }

  // This browser knew a lock in force, and what it kept of it is gone. A machine has to show it again.
  private get mislaid(): boolean {
    return this.chain === null && flagOf(this.d.accountId) === 'on';
  }

  private get kept(): Kept {
    if (this.unread) return 'unreadable';
    if (!this.hasRead) return 'loading';
    return knewLock(this.d.accountId) || this.shown.length > 0 ? 'known' : 'none';
  }

  private get state(): LockView['state'] {
    if (!this.hasRead || this.unread) return 'off';
    if (this.on) return this.live ? 'open' : 'locked';
    if (this.newer || (this.mislaid && !this.mayRetire)) return 'locked';
    return this.chain === null && this.shown.length > 0 ? 'locked' : 'off';
  }

  // The lock kept here is over, and a machine this browser knows has signed for another since. By what is
  // stored: neither its silence nor an answer under another key undoes it.
  private get newer(): boolean {
    return (
      this.chain !== null && !this.on && [...this.known.values()].some((m) => this.placed(m) === 'other')
    );
  }

  // Another account's lock is known here, and none of this one's.
  private get stranger(): boolean {
    return flagOf(this.d.accountId) === null && knowsOther(this.d.accountId);
  }

  private get live(): boolean {
    const { me, until } = this;
    return me !== null && until !== null && this.now() < until && mayUse(me, this.browser);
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
    if (this.over) return;
    this.until = until;
    if (this.isBehind) this.reload();
    else if (chain !== null) this.put(noted(this.note, chain, this.isFreed, this.now()));
    if (me === null && (this.on || this.shown.length > 0)) void this.holder().catch(() => {});
    this.draw();
    void this.learn();
    const timers = this.d.timers ?? TIMERS;
    timers.clear(this.timer);
    if (until !== null) {
      const ms = Math.min((until - this.now()) * 1000, MAX_TIMER_MS);
      this.timer = timers.set(() => void this.turn(() => this.refresh()), Math.max(ms, 1000));
    }
    this.callOld();
  }

  private callOld(): void {
    for (const { state } of [this.chain, ...this.ended, ...this.turnedOff.values()].filter(
      (c) => c !== null,
    )) {
      const id = `lock ${b64(state.lockId)}`;
      if (state.locked || this.told.has(id) || !this.nowhere(state.lockId)) continue;
      this.told.add(id);
      this.d.old?.(state.lockId, offAt(state.lockId));
    }
  }

  // Every machine there is has answered on this visit, and none is under this lock.
  private nowhere(lockId: Uint8Array): boolean {
    const without = (id: string) => {
      const r = this.seen.get(id)?.report;
      if (this.answers.get(id) !== true || !this.trusted(id)) return false;
      return r?.state === 'off' || (r?.state === 'on' && r.lock_id !== b64(lockId));
    };
    return Boolean(this.listed?.size) && this.everyone.every(without);
  }

  // The passkeys that open nothing any more, by what passkeys of this very lock have signed. Never one for
  // having answered here: the control plane chooses which lock it is asked about.
  private get spent(): readonly Passkey[] {
    const { chain } = this;
    if (chain === null) return [];
    const ever = chain.heads.flatMap((_, i) => passkeysAt(chain, i));
    const over = chain.state.locked ? ever.filter((p) => keepsNot(chain.state.passkeys, p)) : ever;
    return over.filter((p) => !this.told.has(b64(p.credentialId)));
  }

  // Another tab wrote the note since this one read it.
  private get isBehind(): boolean {
    return readNote(this.d.accountId) !== this.noteText;
  }

  private get isFreed(): boolean {
    return this.chain?.state.locked === true && this.freed;
  }

  // A note that cannot be written holds in this page alone, and the news comes again in the next.
  private put(next: Note): void {
    if (next === this.note) return;
    this.note = next;
    const text = JSON.stringify(next);
    if (writeNote(this.d.accountId, text)) this.noteText = text;
  }

  // On what the tabs of this browser noted last. Within a turn.
  private async renote(fn: (note: Note) => Note): Promise<void> {
    if (this.isBehind) await this.load();
    if (this.note !== null) this.put(fn(this.note));
  }

  private get news(): News | null {
    const { chain, note } = this;
    if (chain === null || note === null) return null;
    return this.isBehind ? this.snap.news : newsOf(chain, note, this.isFreed, this.now());
  }

  async saw(news: News, marked = false): Promise<void> {
    await this.ready();
    await this.turn(async () => {
      this.reviewing = null;
      if (marked) this.marked = [...this.marked, ...this.freshIn(this.snap.passkeys)];
      const { chain } = this;
      if (chain !== null) await this.renote((n) => saw(n, this.chain ?? chain, news, this.now()));
      this.draw();
    });
  }

  review(news: News): void {
    this.reviewing = news;
    this.draw();
  }

  // Of a lock that took another's place, all but the passkey that was used here.
  private freshIn(passkeys: LockView['passkeys']): string[] {
    const { news } = this;
    const fresh =
      news?.what === 'again' ? passkeys.filter((p) => p.state === 'in' && !p.usedHere) : (news?.added ?? []);
    return fresh.map((p) => b64(p.credentialId));
  }

  private draw(): void {
    const { chain, me, news } = this;
    const machines = new Map<string, MachineView>();
    for (const id of new Set([...this.known.keys(), ...this.answers.keys()])) machines.set(id, this.row(id));
    const holding = [...machines.keys()].filter((id) => this.where(id) === 'locked');
    const called = (p: Passkey) =>
      this.live ? { name: this.names.name(p), was: this.names.was(p) } : { name: '', was: '' };
    const passkeys =
      chain !== null && this.on
        ? passkeyViews(chain, this.pending, holding, called, this.live ? me?.pass : undefined)
        : [];
    const ever = chain === null ? [] : chain.heads.flatMap((_, i) => passkeysAt(chain, i));
    if (chain !== null && this.on)
      for (const id of new Set([...this.known.keys(), ...(this.listed ?? [])])) {
        // By the head it last signed for under its own key, whoever has answered in its place since. One that
        // took other Changes, or was never heard here, may take any passkey that was ever in.
        const m = this.known.get(id);
        const where = m === undefined ? this.where(id) : this.placed(m);
        const lockId = m?.lockId ?? null;
        const forked = where === 'fork' && lockId !== null && same(lockId, chain.state.lockId);
        const unheard = where === 'unknown' && !this.outdated.has(id);
        const at = m === undefined ? -1 : indexOf(chain, m.head);
        const then =
          (forked ? m?.branch?.passkeys : undefined) ?? (forked || unheard ? ever : passkeysAt(chain, at));
        for (const p of then.filter((q, i) => lacks(then.slice(0, i), q))) {
          if (!lacks(chain.state.passkeys, p)) continue;
          const n = passkeys.findIndex((q) => sameKey(p, q));
          const was = passkeys[n];
          const state = lacks(ever, p) ? 'apart' : 'removed';
          if (was === undefined)
            passkeys.push({ ...p, ...called(p), state, acceptedBy: [id], usedHere: false });
          else passkeys[n] = { ...was, acceptedBy: [...was.acceptedBy, id] };
        }
      }
    this.snap = {
      kept: this.kept,
      unread: this.unread ?? 'storage',
      state: this.state,
      trusted: this.browser.is === 'trusted',
      until: this.on && this.live ? this.until : null,
      checked: this.checked,
      asking: this.asking.size > 0,
      passkeys,
      pending: this.due !== null && chain !== null ? kindOf(chain, this.due) : null,
      lost: this.lost,
      names: { waitsFor: this.waitsFor, away: this.on && this.nameless ? this.whoHasNames : null },
      offer: this.passkeyOffer,
      account: this.stranger,
      mayRetire: this.mayRetire,
      awaits: this.wanted(this.listed ?? new Set()).length > 0,
      offered: this.d.offered,
      machines,
      news,
      fresh: [...this.freshIn(passkeys), ...this.marked],
      reviewing: this.reviewing,
    };
    for (const fn of [...this.listeners]) fn();
  }

  // The machines of a lock without names that have not said that they read one with them. Not one that the
  // control plane no longer lists: it leads nobody there, and may be long gone.
  private get waitsFor(): string[] {
    const { chain } = this;
    if (chain === null || !this.on || chain.state.namesKeyId !== undefined) return [];
    const ids = [...(this.listed ?? [])];
    return (ids.length > 0 ? ids : [...this.known.keys()]).filter((id) => {
      const m = this.known.get(id);
      const stands = m === undefined ? 'unknown' : this.placed(m);
      if (stands === 'unknown' && this.outdated.has(id)) return false;
      return !['never', 'unlocked', 'other'].includes(stands) && (m === undefined || !readsNames(m));
    });
  }

  private get nameless(): boolean {
    const state = this.chain?.state;
    return state?.namesKeyId !== undefined && this.names.key(state) === null;
  }

  private get whoHasNames(): 'offline' | 'none' {
    const has = [...(this.listed ?? [])].filter((id) => {
      const m = this.known.get(id);
      return m === undefined || !['never', 'unlocked', 'other'].includes(this.placed(m));
    });
    const lacks = (id: string) => {
      const m = this.known.get(id);
      return (
        m !== undefined &&
        this.answers.get(id) === true &&
        this.where(id) === 'locked' &&
        readsNames(m) &&
        !m.named
      );
    };
    return has.length > 0 && has.every(lacks) ? 'none' : 'offline';
  }

  // Not while this browser is locked: no machine then gives it the secret that opens the names key.
  private async learn(): Promise<void> {
    if (this.learning) return;
    this.learning = true;
    try {
      for (const [id, { report, keyVersion }] of [...this.seen]) {
        const { chain } = this;
        const wrapped = report.names_key;
        if (chain === null || !this.on || !this.live || !this.nameless) return;
        if (wrapped === undefined || !this.believed(id) || this.shut.has(wrapped)) continue;
        this.shut.add(wrapped);
        const s = await this.d.secret(id).catch(() => null);
        if (this.over) return;
        if (s === null || s.keyVersion !== keyVersion) continue;
        const { cpOrigin } = this.d;
        const at = { cpOrigin, machineId: id, keyVersion, epoch: s.epoch };
        const key = await openNamesKey(s.key, at, chain.state.lockId, decodeBase64Url(wrapped));
        if (key === null || !this.isIn || !(await this.names.take(chain.state, key))) continue;
        await this.turn(() => this.refresh());
        return;
      }
    } finally {
      this.learning = false;
    }
  }

  // Of a machine at the state this browser holds: it has no key to the names, and may be given it.
  private lacksNames(m: KnownMachine): boolean {
    const { chain } = this;
    if (chain === null || !this.on || !readsNames(m) || m.named) return false;
    if (!m.vouched && !same(m.begun ?? NONE, chain.state.namesKeyId ?? NONE)) return false;
    return this.names.key(chain.state) !== null && this.placed(m) === 'locked';
  }

  private async vouch(machineId: string): Promise<void> {
    await this.turn(async () => {
      const m = this.known.get(machineId);
      if (m !== undefined && !m.vouched && this.believed(machineId)) await this.keep({ ...m, vouched: true });
    });
  }

  // The lock's names begin here, and these machines were in the person's list, under the lock, as they pressed.
  private async beginNames(begun: Uint8Array, listed: readonly KnownMachine[]): Promise<void> {
    for (const { machineId } of listed) {
      const m = this.known.get(machineId);
      if (m !== undefined) await this.keep({ ...m, begun });
    }
  }

  // Another Change took the place of this browser's own.
  private async losing(chain: Chain, pending: Uint8Array): Promise<void> {
    this.lost = kindOf(chain, pending);
    const made = changeIn(pending);
    if (!same(made.namesKeyId ?? NONE, chain.state.namesKeyId ?? NONE)) await this.names.drop(made);
  }

  private get passkeyOffer(): Offer | null {
    const { chain, opened } = this;
    if (chain === null) return null;
    const { lockId, passkeys } = chain.state;
    const by = opened !== null && same(opened.lockId, lockId) ? opened : null;
    const { accountId } = this.d;
    return mayOffer({
      trusted: this.browser.is === 'trusted',
      open: this.on && this.live,
      checked: this.checked,
      pending: this.pending !== null,
      passkeys,
      by,
      makesHere: by?.makesHere === true,
      answered: (o) => this.refused.has(`${o} ${b64(lockId)}`) || hasAnswered(accountId, o, lockId),
    });
  }

  answered(o: Offer): void {
    if (this.chain === null) return;
    const { lockId } = this.chain.state;
    this.refused.add(`${o} ${b64(lockId)}`);
    keepAnswer(this.d.accountId, o, lockId);
    this.draw();
  }

  private async openedBy(by: Awaited<ReturnType<Touch>> | undefined): Promise<void> {
    this.opened = null;
    const state = this.chain?.state;
    if (state === undefined || by === undefined) return;
    const id = new Uint8Array(by.rawId);
    const makes = (await this.d.makesHere?.()) === true;
    if (this.over) return;
    this.opened = {
      lockId: state.lockId,
      attachment: by.authenticatorAttachment ?? null,
      syncable: state.passkeys.some((p) => p.syncable && same(p.credentialId, id)),
      makesHere: makes,
    };
    this.draw();
  }

  // A machine as a screen shows it.
  private row(machineId: string): MachineView {
    const m = this.known.get(machineId);
    const s = this.seen.get(machineId);
    const where = this.where(machineId);
    const heard = this.trusted(machineId) ? s?.report.state : undefined;
    const last = m === undefined || m.at === 0 ? heard : m.state;
    const off = last === 'off';
    const placed = m === undefined ? 'unknown' : this.placed(m);
    const split = m !== undefined && this.forked(m);
    return {
      stands: this.word(machineId, where, off),
      off,
      on: last !== undefined && !off,
      behind: ['behind', 'joining', 'fork', 'unreadable', 'unwritable'].includes(placed),
      stuck: ['fork', 'unreadable', 'unwritable'].includes(placed) || this.balks(machineId, placed),
      split,
      unread: !split && placed === 'fork' && m !== undefined && this.ours(m),
      unwritable: placed === 'unwritable',
      branch: split && m.head !== null && m.branch ? { id: b64(m.head), passkeys: m.branch.passkeys } : null,
      other: where === 'other',
      ...(s !== undefined && this.believed(machineId) ? s.told : sharesIn(undefined)),
    };
  }

  // It was handed what it lacks and did not take it. A gap is only asked for again.
  private balks(machineId: string, placed: Where): boolean {
    const no = this.believed(machineId) ? this.seen.get(machineId)?.report.refused : undefined;
    return ['behind', 'joining'].includes(placed) && no !== undefined && no !== 'gap';
  }

  private word(machineId: string, where: Where, off: boolean): Standing {
    // First: whoever names another key also says who is there, and could hide it so.
    if (where === 'identity') return 'changed';
    if (this.up !== null && !this.up.has(machineId)) return 'offline';
    if (where === 'unknown') return this.outdated.has(machineId) ? 'unlocked' : 'offline';
    if (this.answers.get(machineId) === false) return 'offline';
    return off ? 'unlocked' : 'locked';
  }

  // The lock kept here may be one nobody can open any more, or what was kept of it is gone: a machine has
  // signed that it is off, and none that answers has a lock. One that does not answer may still have it:
  // were that enough to stop this, a person who lost their passkeys could never have Lock again.
  private get mayRetire(): boolean {
    const { chain } = this;
    if (!this.on && !this.mislaid) return false;
    const off = [...this.seen].some(([id, { report }]) => {
      if (this.answers.get(id) !== true || !this.trusted(id) || report.state !== 'off') return false;
      if (chain === null) return true;
      const had = this.known.get(id)?.lockId ?? null;
      return had !== null && same(had, chain.state.lockId);
    });
    return off && !this.inForce;
  }

  // One of the machines, when it was last asked, said that it has a lock: this one, a newer one, or one
  // it cannot read.
  private get inForce(): boolean {
    const { chain } = this;
    return [...this.seen].some(([id, { report: r }]) => {
      if (this.answers.get(id) !== true || r.state === 'off' || !this.trusted(id)) return false;
      // It was away when this lock was turned off, and has yet to be told.
      const old = chain !== null && !this.on && r.lock_id === b64(chain.state.lockId) && r.head !== undefined;
      return !(old && indexOf(chain, decodeBase64Url(r.head ?? '')) >= 0);
    });
  }

  // The key that signed this machine's last report is the one this browser holds it to.
  private believed(machineId: string): boolean {
    const [m, s] = [this.known.get(machineId), this.seen.get(machineId)];
    return m !== undefined && s !== undefined && this.holds(m, s);
  }

  private holds(m: KnownMachine, s: Pick<Seen, 'machineKey' | 'keyVersion'>): boolean {
    return m.keyVersion === s.keyVersion && same(m.machineKey, s.machineKey);
  }

  // The first key a machine is seen with is taken for its own. Only another one, later, is not.
  private trusted(machineId: string): boolean {
    return !this.known.has(machineId) || this.believed(machineId);
  }

  private where(machineId: string): Where {
    const m = this.known.get(machineId);
    if (m === undefined) {
      const r = this.seen.get(machineId)?.report;
      if (r === undefined) return 'unknown';
      return r.state === 'off' ? 'never' : 'other';
    }
    return this.seen.has(machineId) && !this.believed(machineId) ? 'identity' : this.placed(m);
  }

  // By what this machine last signed, whoever has answered in its place since.
  private placed(m: KnownMachine): Where {
    if (m.at === 0) return 'unknown';
    if (m.state === 'unreadable' || m.state === 'unwritable') return m.state;
    const { chain } = this;
    const { lockId } = m;
    const ours = this.ours(m);
    if (m.state === 'off') return ours ? 'unlocked' : 'never';
    if (chain === null || !ours) {
      if (this.old(m) !== null) return 'behind';
      return lockId !== null && this.gaveUp(lockId) ? 'fork' : 'other';
    }
    if (m.state === 'joining') return m.state;
    const at = indexOf(chain, m.head);
    if (at < 0) return 'fork';
    return at === chain.heads.length - 1 ? 'locked' : 'behind';
  }

  private ours({ lockId }: KnownMachine): boolean {
    return this.chain !== null && lockId !== null && same(lockId, this.chain.state.lockId);
  }

  // By two histories that were both checked, and hold another Change for one and the same state. A head this
  // browser does not know is no more than a machine's word, and may as well be ahead of the chain kept here.
  private forked(m: KnownMachine): boolean {
    const here = m.branch && this.chain?.heads[m.branch.at];
    return (
      this.placed(m) === 'fork' && this.ours(m) && here !== undefined && !same(here, m.branch?.head ?? NONE)
    );
  }

  // Another took its place, and it is never gone back to.
  private gaveUp(lockId: Uint8Array): boolean {
    return this.ended.some((c) => same(c.state.lockId, lockId));
  }

  // The lock this machine is still under, where that was turned off and another has taken its place.
  private old(m: KnownMachine): OwnChain | null {
    const { lockId, head } = m;
    if (m.state !== 'on' || lockId === null) return null;
    return (
      this.ended.find((c) => same(c.state.lockId, lockId) && !c.state.locked && indexOf(c, head) >= 0) ?? null
    );
  }

  private silence(machineId: string): LockStop {
    return new LockStop(this.outdated.has(machineId) ? 'old' : 'silent');
  }

  // Why it goes no further with a machine that stands there after it was handed what it lacks.
  private stopAt(machineId: string, where: Where): LockStop {
    if (this.answers.get(machineId) !== true) return this.silence(machineId);
    const m = this.known.get(machineId);
    const named = this.chain?.state.namesKeyId !== undefined;
    if (named && (where === 'behind' || where === 'joining') && m !== undefined && !readsNames(m))
      return new LockStop('old');
    return new LockStop(where === 'locked' ? 'stuck' : STOPS[where]);
  }

  private identity(machineId: string, s: Pick<Seen, 'machineKey' | 'keyVersion'>): MachineIdentity {
    const { cpOrigin, accountId } = this.d;
    return { cpOrigin, accountId, machineId, machineKey: s.machineKey, keyVersion: s.keyVersion };
  }

  // For what has only just changed: an answer under way may be from before that.
  private async anew(machineId: string): Promise<Seen | null> {
    await this.asking.get(machineId)?.catch(() => {});
    return this.consult(machineId);
  }

  // One asking at a time for each machine; whoever comes meanwhile gets its answer.
  private consult(machineId: string): Promise<Seen | null> {
    const running = this.asking.get(machineId);
    if (running !== undefined) return running;
    this.asked.set(machineId, this.now());
    const p = this.ask(machineId).finally(() => {
      if (this.asking.get(machineId) === p) this.asking.delete(machineId);
      if (!this.over && this.asking.size === 0) this.draw();
    });
    // Whatever it was asked for: what it lacks is signed, and goes to it now that it is there.
    p.then(
      (s) => {
        if (s !== null) this.brought(machineId).catch(() => {});
      },
      () => {},
    );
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
      else if (this.parted(machineId, ours, s)) {
        const all = await this.read(machineId, 0);
        if (all !== null && same(all.machineKey, s.machineKey))
          s = { ...all, report: joined(s.report, all.report) };
      }
    if (this.over) return null;
    const got = s;
    await this.turn(async () => {
      try {
        if (got !== null) await this.judge(machineId, got);
      } catch (e) {
        // What it said could not be kept, so what the view has of it is not from now.
        this.answers.set(machineId, false);
        this.draw();
        throw e;
      }
      // After it was judged: until then the view has what the machine said before.
      this.answers.set(machineId, got !== null);
      await this.refresh();
    });
    this.sweep();
    return this.over ? null : got;
  }

  // It took other Changes than those kept here, and which passkeys they left there is not known yet.
  private parted(machineId: string, ours: Chain, { report: r, changes }: Seen): boolean {
    if (r.state !== 'on' || r.head === undefined) return false;
    const head = decodeBase64Url(r.head);
    if (indexOf(ours, head) >= 0) return false;
    const m = this.known.get(machineId);
    if (m?.branch !== undefined && m.head !== null && same(m.head, head)) return false;
    const [next] = changes;
    try {
      return next === undefined || !same(madeOn(next), headOf(ours));
    } catch (e) {
      if (e instanceof LockError) return true;
      throw e;
    }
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
    const was = this.known.get(machineId);
    return was?.head != null && same(was.head, head) ? was.branch : undefined;
  }

  // All parts of one report, from the Change after number from. Null for none that is whole.
  private async read(machineId: string, from: number, hand?: Hand): Promise<Seen | null> {
    let whole: Seen | null = null;
    for (let n = 0, at = from; n < MAX_PARTS && !this.over; n++) {
      const a = await askLock(this.d, machineId, at, n === 0 ? hand : undefined);
      if (a === OUTDATED) this.outdated.add(machineId);
      else this.outdated.delete(machineId);
      if (a === OUTDATED || a === null) return null;
      const changes = (a.report.changes ?? []).map(decodeBase64Url);
      if (whole === null) {
        const { report, machineKey, keyVersion } = a;
        const told = sharesIn(undefined);
        whole = { machineKey, keyVersion, report, changes, from, at: this.now(), told };
      } else {
        // Each part is a report of its own, and what it says must be the word of one machine. The last
        // one's head is what all of the Changes have to end at.
        if (!same(a.machineKey, whole.machineKey) || a.keyVersion !== whole.keyVersion) return null;
        whole.changes.push(...changes);
        whole.report = joined(whole.report, a.report);
      }
      if (a.report.more !== true) return { ...whole, told: sharesIn(whole.report) };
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
      const by = `${machineId} ${s.keyVersion} ${b64(s.machineKey)}`;
      if (r.state === 'off') {
        this.showed.delete(by);
        if (chain?.state.locked === false) this.turnedOff.set(b64(chain.state.lockId), chain);
      } else if (chain?.state.locked) {
        this.showed.set(by, chain.state.lockId);
        this.offer(chain);
      }
      const has = [...this.showed.values()];
      this.shown = this.shown.filter((c) => has.some((id) => same(id, c.state.lockId)));
      if (this.believed(machineId) || (this.mislaid && this.trusted(machineId)))
        await this.keep(this.asReported(machineId, s));
      return;
    }
    if (!this.trusted(machineId)) return;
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
  }

  // A machine this browser believes stands at theirs: the only way the chain kept here gets longer.
  private async follow(ours: OwnChain, theirs: Chain): Promise<void> {
    const { store, accountId } = this.d;
    const { pending } = this;
    let next: OwnChain;
    let mine: Me | undefined;
    if (pending !== null) {
      const s = await settle(ours, pending, theirs);
      if (s.what === 'send' || s.what === 'fork') return;
      next = s.chain;
      if (s.what === 'taken') {
        if (this.me !== null && hasPass(pending)) {
          const me = this.passOf(this.me, pending);
          // A Change after it may have ended every pass, this one too.
          const holds = await verifyPass(next.state, pending, this.now()).catch(() => null);
          if (me !== null && holds !== null && this.isIn) mine = { ...me, outs: this.outs };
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
      this.me = await this.usable(await store.me(accountId));
      if (pending !== null) await store.dropPending(accountId, pending);
    } else {
      // Another tab was further, or has another lock by now. This page goes by that, or the next Change made
      // here would be on a state that is over already.
      await this.load();
      if (mine !== undefined && !this.live && this.isIn) await this.keepLive(mine);
    }
    if (this.chain?.state.locked === false) setFlag(accountId, 'over');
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

  private asReported(machineId: string, s: Seen): KnownMachine {
    const { state, key, lock_id, head, reads, names_key } = s.report;
    return {
      account: this.d.accountId,
      machineId,
      machineKey: s.machineKey,
      keyVersion: s.keyVersion,
      lockKey: decodeBase64Url(key),
      state,
      lockId: lock_id === undefined ? (this.known.get(machineId)?.lockId ?? null) : decodeBase64Url(lock_id),
      head: head === undefined ? null : decodeBase64Url(head),
      at: s.at,
      reads,
      named: names_key !== undefined,
    };
  }

  private async keep(m: KnownMachine): Promise<void> {
    const was = this.known.get(m.machineId)?.lockKey ?? null;
    this.known.set(m.machineId, await this.d.store.keepMachine(m));
    // It makes its lock key from its secret, so a new one means a new secret.
    if (m.lockKey !== null && (was === null || !same(was, m.lockKey))) this.d.renewed?.(m.machineId);
  }

  private get isIn(): boolean {
    return !this.over && signOuts() === this.outs;
  }

  // Signed out meanwhile, here or in another page: nothing of what was under way is written any more.
  private stillIn(): void {
    if (!this.isIn) throw new LockStop('storage');
  }

  // Given up during the touch, a passkey may have been called unknown by now.
  private stillMade(credentialId: Uint8Array): void {
    if (this.left.has(b64(credentialId))) throw new LockStop('storage');
  }

  // False where another tab has taken the history further than on: what it kept beside it then stands.
  private async keepMe(m: Omit<Me, 'outs'>, on: OwnChain): Promise<boolean> {
    this.stillIn();
    const me = { ...m, outs: this.outs };
    const at = { lockId: on.state.lockId, changes: on.changes };
    if (!(await this.d.store.keepMe(this.d.accountId, me, at))) return false;
    this.me = me;
    return true;
  }

  // The pass that came with a Change, where this browser still has its key and may use it. Another tab's touch
  // may have brought another key meanwhile.
  private passOf(mine: Mine, change: Uint8Array): Omit<Me, 'outs'> | null {
    const { browserKey, issuedAt: from, notAfter: until } = passIn(decodeSigned(change).statement);
    const { key } = mine;
    const session = boundTo({ from, until }, this.browser);
    const me = { key, browserKey: mine.browserKey, pass: change, session };
    return same(browserKey, mine.browserKey) && mayUse(me, this.browser) ? me : null;
  }

  // Before anything about a machine: what this browser knows has been read, or it goes no further.
  private async ready(): Promise<void> {
    await this.loaded;
    await this.last;
    if (this.over) throw new LockStop('refused');
    if (this.unread) throw new LockStop(this.unread);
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
    if (guest || (!this.on && !this.mislaid)) return null;
    const isNamed = (m: KnownMachine) =>
      named === null ||
      (named.key_version === m.keyVersion && same(decodeBase64Url(named.pub), m.machineKey));
    let m = this.known.get(machineId) ?? null;
    if (m !== null && !isNamed(m)) throw new LockStop('identity');
    if (m === null || m.lockKey === null) {
      if ((await this.consult(machineId)) === null) {
        if (!this.outdated.has(machineId)) throw new LockStop('silent');
        // It is opened as without Lock. Were it said of one that is locked, that one lets nobody in.
        if (m === null && named === null) return null;
        if (m === null && named !== null)
          await this.keep(this.fresh(machineId, decodeBase64Url(named.pub), named.key_version));
      }
      m = this.known.get(machineId) ?? null;
      if (this.mislaid && this.shown.length > 0) throw new LockStop('unlock');
      if (m === null || !isNamed(m) || this.where(machineId) === 'identity') throw new LockStop('identity');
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
    if (m === undefined || m.lockKey === null || me === null || !this.live) return NOTHING;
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
    const said = await this.consult(machineId);
    if (said === null) throw this.silence(machineId);
    if (this.chain === null) {
      if (said.report.state === 'off' && this.trusted(machineId)) return;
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
  private async brought(machineId: string): Promise<Where> {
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

  private async bring(machineId: string): Promise<Where> {
    const stands = this.where(machineId);
    if (stands === 'behind' || stands === 'joining' || (this.pending !== null && stands === 'locked'))
      await this.give(machineId);
    await this.giveNames(machineId);
    return this.where(machineId);
  }

  // Alone, once the machine has signed that it is on at this very state. It never goes with what turns Lock
  // on: that is sealed to a secret from before, which the control plane may have been given.
  private async giveNames(machineId: string): Promise<void> {
    const m = this.known.get(machineId);
    if (m === undefined || m.lockKey === null || !this.lacksNames(m)) return;
    const key = this.chain === null ? null : this.names.key(this.chain.state);
    if (key === null) return;
    const take = { head: b64(m.head ?? NONE), changes: [], names_key: b64(key) };
    await this.ask(machineId, { lockKey: m.lockKey, keyVersion: m.keyVersion, take });
  }

  // The Changes a machine lacks, the pending one too.
  private async give(machineId: string): Promise<void> {
    let sent = 0;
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
      // It takes none that lacks the head it was added with.
      if (none && indexOf(whole, m.head) < 0) return;
      const at = none ? sent : indexOf(whole, m.head);
      const missing = whole.changes.slice(at);
      if (at < 0 || (missing.length === 0 && !none)) return;
      this.noteGiven(m);
      const { s, end } = await this.hand(machineId, m.lockKey, m, whole, at, none && sent === 0);
      if (none && s?.report.refused === 'gap' && end > sent && end < whole.changes.length) {
        // It says so to each part before the one with that head.
        sent = end;
        continue;
      }
      if (s === null || s.report.refused !== undefined) return;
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
    return { s: await this.ask(machineId, { lockKey, keyVersion: m.keyVersion, take }), end };
  }

  // Made ahead where a touch is likely: it has to follow the press at once. A key goes with its pass: the
  // history holds passes too, and one of 30 days there would open for whoever has the key.
  private holder(): Promise<Mine> {
    if (this.me !== null && mayUse(this.me, this.browser)) return Promise.resolve(this.me);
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
    if (this.over || this.unread) throw new LockStop(this.unread ?? 'storage');
  }

  async unlock(k: Pick<Passkeys, 'touch'>, machineId?: string): Promise<Outcome> {
    await this.readable();
    const wanting = (): boolean => (this.chain === null ? this.shown.length === 0 : this.on && !this.checked);
    let other = await this.otherLock(machineId);
    // No passkey signs for a lock that only this browser remembers: each machine may have gone on since and
    // refuse the pass, and whoever keeps their answers back would choose what is signed for. Asked here
    // only where nobody was before the press, for a wait can cost the press its dialog.
    if (other === null && wanting()) {
      await this.hear(() => !wanting());
      if (wanting()) return 'no-machine';
      other = await this.otherLock(machineId);
    }
    const { chain } = this;
    const target = other ?? (chain === null ? this.shown[0] : undefined);
    if (target === undefined && !this.on) return 'no-machine';
    const over = chain?.state.lockId ?? null;
    const mine = await this.holder();
    const who = { accountId: this.d.accountId, browserKey: mine.browserKey, origin: this.d.cpOrigin };
    const term = this.term();
    const session = boundTo(term, this.browser);
    const by: Awaited<ReturnType<Touch>>[] = [];
    const touch: Touch = async (o) => {
      const a = await k.touch(o);
      by.push(a);
      return a;
    };
    const outcome = await attempt(async () => {
      if (target !== undefined) {
        const joined = await join(target, who, term, touch, this.unsaid);
        const me = { ...mine, pass: joined.pass, session };
        await saved(() => this.turn(() => this.adopt(joined.chain, me, over)));
      } else if (chain !== null) {
        const pass = await newPass(chain, who, term, touch);
        await saved(() => this.turn(() => this.keepLive({ ...mine, pass, session })));
      }
    });
    if (outcome === 'done') {
      await this.turn(() => this.judgeAll());
      // A Change that ended every pass arrived while the person was touching.
      if (!this.live) return 'needs-unlock';
      this.openedBy(by[0]).catch(() => {});
    }
    this.unsaid = outcome === 'again';
    // Perhaps this one was made up, and the next is the owner's. A device that holds none of the passkeys
    // asked for offers nothing, which reads as declined.
    if (['other-passkey', 'removed', 'declined'].includes(outcome) && other === null && target !== undefined)
      this.shown = [...this.shown.filter((c) => c !== target), target];
    const asked = (target ?? chain)?.state.passkeys;
    return outcome === 'declined' && asked?.every((p) => staysPut(p) && !this.isHere(p))
      ? 'elsewhere'
      : outcome;
  }

  // Made in this browser, or used in it last.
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
    const has = (m: KnownMachine) => m.state !== 'off' && !['other', 'unknown'].includes(this.placed(m));
    const ours = this.on && [...this.known.values()].some(has);
    const ids = machineId !== undefined ? [machineId] : ours ? [] : [...this.known.keys()];
    for (const id of ids) {
      if (this.chain === null || this.where(id) !== 'other') continue;
      // What it said while this browser held another chain is only what came after that one's.
      if (this.seen.get(id)?.report.first === undefined) await this.consult(id);
      const s = this.seen.get(id);
      const chain = s !== undefined && this.where(id) === 'other' ? await this.open(s) : null;
      if (chain?.state.locked) return chain;
    }
    return null;
  }

  // Not one that is over already: another tab may have put a good one there. Nor one that was signed while
  // the person took back their trust in this browser.
  private async keepLive(me: Omit<Me, 'outs'>, again = true): Promise<void> {
    const { chain } = this;
    this.spare = null;
    if (chain === null || !mayUse(me, this.browser)) return;
    try {
      await verifyPass(chain.state, me.pass, this.now());
    } catch (e) {
      if (e instanceof LockError) return;
      throw e;
    }
    if ((await this.keepMe(me, chain)) || !again) return;
    await this.load();
    await this.keepLive(me, false);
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
    this.showed.clear();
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

  // A machine has answered since the page opened, under the key it is known by.
  private get checked(): boolean {
    return [...this.seen.keys()].some((id) => this.trusted(id));
  }

  // Until enough of the machines have answered, or none did.
  private async hear(enough: () => boolean): Promise<void> {
    const all = [...new Set([...this.known.keys(), ...(this.up ?? [])])].map((id) => this.consult(id));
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
    for (const [id, s] of [...this.seen]) await this.judge(id, s);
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
    const { accountId, rpId, cpOrigin } = this.d;
    const flag = flagOf(accountId);
    if (this.begun === null) {
      const lock = await newLock();
      const { lockId } = lock;
      const outcome = await making(async () => {
        const made = await k.create(
          createOptions({ rpId, lockId, name, existing: [], where: this.keptWhere(false) }),
        );
        this.turning = new Uint8Array(made.rawId);
        await this.hold(this.turning, lockId, false);
        this.begun = { lock, passkey: createdPasskey(made, this.now()), namesKey: newNamesKey() };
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
    this.newEnough(there);
    const mine = await this.holder();
    const called = await new Promise<string>((resolve) => created((c = '') => resolve(c), begun.passkey));
    // Another tab may have been first meanwhile.
    if (this.locked || flagOf(accountId) !== flag) return 'locked';
    const over = this.chain?.state.lockId ?? null;
    const { lock, passkey, namesKey } = begun;
    const { lockId } = lock;
    if (!this.sign(passkey.credentialId)) {
      this.begun = null;
      return 'lost';
    }
    const { from, until } = this.term();
    const session = boundTo({ from, until }, this.browser);
    let first = true;
    let handed = false;
    const outcome = await attempt(async () => {
      const { browserKey } = mine;
      const pass = {
        lockId,
        accountId,
        browserKey,
        issuedAt: from,
        notAfter: until,
        epoch: lockId,
      };
      const sealedName = called === '' ? NONE : await sealLabel(lockId, namesKey, passkey, called);
      const id = await namesKeyId(lockId, namesKey);
      const passkeys = [{ ...passkey, sealedName }];
      const state = { lockId, accountId, rpId, origins: [cpOrigin], passkeys, namesKeyId: id, pass };
      const signed = await begin(state, k.touch);
      this.begun = null;
      const genesis = await lock.genesis(encodeFirst(state));
      const chain = await loadChain(lockId, { first: signed, genesis, changes: [] });
      await verifyPass(chain.state, signed, this.now());
      handed = true;
      await saved(async () => {
        await this.names.keep(id, namesKey);
        await this.turn(async () => {
          this.stillMade(passkey.credentialId);
          await this.renote((n) => withOwn(n, b64(headOf(chain))));
          first = await this.adopt(chain, { ...mine, pass: signed, session }, over);
          if (!first) return;
          await this.judgeAll();
        });
      });
    });
    // What was signed, if anything, never left this page.
    if (!handed) this.unsign(passkey.credentialId);
    if (outcome !== 'done') return outcome;
    if (!first) {
      await this.names.drop({ lockId, namesKeyId: await namesKeyId(lockId, namesKey) });
      return 'locked';
    }
    await Promise.allSettled(there.map((id) => this.lockUp(id, false)));
    // By what each has signed, and not by how the asking went.
    const on = (id: string) => this.answers.get(id) === true && this.where(id) === 'locked';
    const ids = machines.map((m) => m.machine_id);
    return { locked: ids.filter(on), notLocked: ids.filter((id) => !on(id)) };
  }

  // A new lock needs a machine that reads its statements. One that answers and does not say so is from before
  // locks had names.
  private newEnough(there: readonly string[]): void {
    const heard = there.flatMap((id) => (this.outdated.has(id) ? [] : (this.seen.get(id)?.report ?? [])));
    if (heard.length > 0 && !heard.some(readsNames)) throw new LockStop('old');
  }

  async lockMachine(machineId: string): Promise<void> {
    await this.ready();
    await this.lockUp(machineId, true);
  }

  // ask: false for one that answered a moment ago. What it signs after the start is what counts.
  private async lockUp(machineId: string, ask: boolean): Promise<void> {
    if (!this.on || !this.live) throw new LockStop('unlock');
    if (ask || this.answers.get(machineId) !== true)
      if ((await this.consult(machineId)) === null) throw this.silence(machineId);
    await this.vouch(machineId);
    let stands = await this.brought(machineId);
    if (stands === 'never') {
      const m = this.known.get(machineId);
      if (this.chain?.state.namesKeyId !== undefined && m !== undefined && !readsNames(m))
        throw new LockStop('old');
      const no = await this.start(machineId);
      // Its answer may be lost: by then the machine has a new secret. What it reports is what counts.
      if ((await this.anew(machineId)) === null) throw new LockStop('silent');
      stands = await this.brought(machineId);
      if (stands === 'never' && no !== null) throw new LockStop(no);
    }
    if (stands !== 'locked') throw this.stopAt(machineId, stands);
  }

  // What the machine said against it, if it said so.
  private async start(machineId: string): Promise<Stop | null> {
    const { chain, me } = this;
    const m = this.known.get(machineId);
    if (chain === null || me === null || m === undefined || m.lockKey === null) return null;
    this.noteGiven(m);
    // The first pass brings the lock with it. With any other the machine has to have been given the chain.
    if (chain.changes.length > 0 || !same(me.pass, chain.first)) {
      let at = 0;
      // The lock itself goes in the first part, which may have no room for a Change beside it.
      let first = true;
      let again = true;
      while (first || at < chain.changes.length) {
        const { s, end } = await this.hand(machineId, m.lockKey, m, chain, at, first);
        if (s?.report.refused === 'gap' && !first && again) {
          // It keeps what it was given in memory only, and has lost it: once more from the start.
          again = false;
          first = true;
          at = 0;
          continue;
        }
        if (s?.report.refused === 'ended') return 'ended';
        if (s === null || s.report.refused !== undefined || (end === at && !first)) return null;
        first = false;
        at = end;
      }
    }
    const args = {
      lock_id: b64(chain.state.lockId),
      head: b64(headOf(chain)),
      genesis: b64(chain.genesis),
    };
    const target = { kind: 'machine' as const, id: machineId };
    const doc = { kind: 'lock.start' as const, key: opKey(), target, args };
    const r = await this.d.run(machineId, doc).catch((e: unknown) => {
      if (e instanceof OperationUnsettled && e.code === 'rate_limited') throw new LockStop('busy');
      return null;
    });
    // Its answer to a lock that was taken off there, and to one that is on: which, its report tells.
    return r?.ok === false && r.error.code === 'permission_denied' ? 'ended' : null;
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
    const term = this.term();
    const begins = chain.state.namesKeyId === undefined && this.waitsFor.length === 0;
    const namesKey = begins ? newNamesKey() : this.names.key(chain.state);
    // Before the touch: what a machine is while the passkey dialog is up, nobody has seen.
    const listed = machines
      .flatMap((m) => (m.status === 'revoked' ? [] : (this.known.get(m.machine_id) ?? [])))
      .filter((m) => ['locked', 'behind', 'joining'].includes(this.placed(m)));
    this.lost = null;
    let made = NONE;
    let kept = 'over' as 'kept' | 'other' | 'over';
    const added = 'add' in c ? c.add.credentialId : null;
    // Another page told the password manager that it opens nothing.
    if (added !== null && !this.sign(added)) return 'lost';
    const outcome = await attempt(async () => {
      const edit = await editOf(chain.state, c, namesKey);
      made = await newChange(chain, edit, who, term, k.touch);
      const next = headOf(await extend<Chain>(chain, [made]));
      await saved(() =>
        this.turn(async () => {
          this.stillIn();
          if (added !== null) this.stillMade(added);
          await this.renote((n) => withOwn(n, b64(next)));
          // Before it goes anywhere: after a reload the same bytes have to be sent again.
          if (begins && edit.namesKeyId !== undefined && namesKey !== null)
            await this.names.keep(edit.namesKeyId, namesKey);
          const on = { lockId: chain.state.lockId, changes: chain.changes };
          kept = await this.d.store.keepPending(this.d.accountId, made, on);
          if (kept !== 'kept') return this.load();
          this.pending = made;
          this.spare = null;
          if (begins && edit.namesKeyId !== undefined) await this.beginNames(edit.namesKeyId, listed);
          const me = this.me === null && hasPass(made) ? this.passOf(mine, made) : null;
          if (me !== null) await this.keepMe(me, chain);
          await this.refresh();
        }),
      );
    });
    // What was signed, if anything, never left this page.
    if (added !== null && kept !== 'kept') this.unsign(added);
    if (outcome !== 'done') return outcome;
    if (kept === 'other') return 'pending';
    // Else another Change arrived during the touch, and no machine can take this one any more.
    if (kept === 'kept') await this.send(there);
    // Another tab may have settled it, so the history says what became of it.
    if (
      (kept === 'kept' && this.pending !== null) ||
      (this.chain !== null && (await holdsChange(this.chain, made)))
    ) {
      if (added !== null && this.making.get(b64(added))?.here) this.answered('here');
      return 'done';
    }
    await this.losing(chain, made);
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
    if (at.some((id) => this.where(id) === 'locked')) return true;
    for (const id of at) if ((await this.brought(id)) === 'locked') return true;
    return false;
  }

  // The pending Change, and whatever else each lacks, to every machine that is there. To one alone first,
  // so that what became of it is known before the others hear of it.
  private async send(there: readonly string[]): Promise<void> {
    const hand = async (id: string) => {
      if ((await this.consult(id)) !== null) await this.brought(id);
    };
    let n = 0;
    while (n < there.length && this.pending !== null) await hand(there[n++] ?? '').catch(() => {});
    await Promise.allSettled(there.slice(n).map(hand));
  }

  async taken(machineId: string): Promise<void> {
    await this.ready();
    const answered = (await this.anew(machineId)) !== null;
    if (answered && this.chain === null) {
      // It lost what it knew, and cannot tell what the machine has.
      if (this.shown.length > 0 || (this.mislaid && this.where(machineId) !== 'never'))
        throw new LockStop('unlock');
      return;
    }
    if (answered) await this.brought(machineId);
    const there = (): boolean => {
      if (this.over) throw new LockStop('silent');
      if (this.answers.get(machineId) !== true || this.due !== null) return false;
      const stands = this.where(machineId);
      if (stands === 'behind' || stands === 'joining' || stands === 'unknown') return false;
      if (this.on ? stands === 'locked' : stands === 'unlocked' || stands === 'never') return true;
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
    if (this.chain === null || !this.on) throw new LockStop('unlock');
    const { lockId, rpId, passkeys } = this.chain.state;
    return createOptions({ rpId, lockId, name, existing: passkeys, where: this.keptWhere(here) });
  }

  async made(credentialId: Uint8Array, here: boolean): Promise<void> {
    if (this.chain === null || !this.on) throw new LockStop('unlock');
    await this.hold(credentialId, this.chain.state.lockId, here);
  }

  private async hold(credentialId: Uint8Array, lockId: Uint8Array, here: boolean): Promise<void> {
    const { accountId } = this.d;
    const id = b64(credentialId);
    const letGo = await holdMade(accountId);
    if (this.over) {
      void letGo();
      throw new LockStop('storage');
    }
    this.noteFor(id, b64(lockId), this.everyone);
    this.making.set(id, { lockId, here, noted: madeFor(accountId, id) !== null, signed: 0, letGo });
  }

  private noteFor(id: string, lockId: string, machines: readonly string[]): void {
    const { accountId } = this.d;
    const before = madeFor(accountId, id)?.machines ?? [];
    noteMade(accountId, id, { lockId, machines: [...new Set([...before, ...machines])] });
  }

  // Before a machine is given anything signed: it may have joined after the touch.
  private noteGiven(m: KnownMachine): void {
    for (const id of allMade(this.d.accountId)) {
      const made = madeFor(this.d.accountId, id);
      if (made !== null) this.noteFor(id, made.lockId, [named(m.machineId, b64(m.machineKey))]);
    }
  }

  private get everyone(): string[] {
    return [...this.known.keys(), ...(this.listed ?? [])];
  }

  // False where the person gave it up, or another page told the password manager that it opens nothing: it
  // must be in no lock now.
  private sign(credentialId: Uint8Array): boolean {
    const id = b64(credentialId);
    if (this.left.has(id)) return false;
    const m = this.making.get(id);
    if (m === undefined) return true;
    if (m.noted && madeFor(this.d.accountId, id) === null) return false;
    if (m.noted) this.noteFor(id, b64(m.lockId), this.everyone);
    m.signed++;
    return true;
  }

  // What the last press signed, if anything, never left this page. One before it may have.
  private unsign(credentialId: Uint8Array): void {
    const m = this.making.get(b64(credentialId));
    if (m !== undefined) m.signed--;
  }

  leave(credentialId: Uint8Array): boolean {
    const id = b64(credentialId);
    const m = this.making.get(id);
    if (m === undefined) return false;
    this.making.delete(id);
    this.left.add(id);
    if (m.signed === 0) this.tell(credentialId, m.lockId);
    const free = m.letGo();
    if (m.signed > 0) free.then(() => this.sweep()).catch(() => {});
    return m.signed === 0;
  }

  leaveNew(): void {
    const id = this.turning;
    this.turning = null;
    this.begun = null;
    if (id !== null) this.leave(id);
  }

  // Every way to call a passkey unknown ends here. A password manager may then delete it on all of the
  // person's devices, so never one that a lock or a Change known here has in. And never while a lock other
  // than its own may be in force: some systems delete another account's passkey of the same site instead, and
  // to them each lock is an account.
  private tell(credentialId: Uint8Array, lockId: Uint8Array): void {
    const { chain, pending } = this;
    const { accountId } = this.d;
    const other =
      (this.on && chain !== null && !same(chain.state.lockId, lockId)) ||
      this.newer ||
      this.mislaid ||
      this.shown.length > 0 ||
      this.ended.some((c) => c.state.locked) ||
      knowsOther(accountId) ||
      othersMade(accountId);
    const isOver = chain !== null && !chain.state.locked;
    if (other || (!isOver && this.isKnown(credentialId))) return;
    if (pending !== null && !keepsNot(changeIn(pending).passkeys, { credentialId })) return;
    const id = b64(credentialId);
    dropMade(accountId, id);
    if (this.told.has(id)) return;
    this.told.add(id);
    this.d.gone?.(credentialId);
  }

  private isKnown(credentialId: Uint8Array): boolean {
    return [this.chain, ...this.ended].some(
      (c) => c !== null && !keepsNot(c.state.passkeys, { credentialId }),
    );
  }

  // One at a time: a sweep that finds the browser's lock taken by the one before it would be left out.
  private sweep(): void {
    this.sweeps = this.sweeps.then(() => this.sweepNow()).catch(() => {});
  }

  // The passkeys that a page made and never saw into a lock, and those that open nothing any more. Something
  // may be signed for one of the first, and a machine that is away still takes the others. So every machine
  // has to have signed for what leaves it out: for the present state, for a Change made on an earlier one is
  // one that it can take no more; or for being off. And all just now: what this browser remembers of a silent
  // one can be from before it lost power. Those are the machines known here, the listed ones and, for one that
  // was made here, the ones in its note, for a browser can lose its database and a list can leave one out.
  private async sweepNow(): Promise<void> {
    const { accountId, store } = this.d;
    if (allMade(accountId).length === 0 && this.spent.length === 0) return;
    await whenNoneHeld(accountId, () =>
      this.turn(async () => {
        const { chain } = this;
        // By the disk: another page's Change is there before this page hears of it.
        const [pending, kept] = [await store.pending(accountId), await store.chain(accountId)];
        const mine = chain && { lockId: chain.state.lockId, changes: chain.changes };
        if (this.over || pending !== null) return;
        if (mine === null ? kept !== null : !sameHistory(kept, mine)) return;
        const past = (name: string) => {
          const { machineId, key } = nameOf(name);
          const where = this.where(machineId);
          const without = where === 'never' || where === 'unlocked' || where === 'locked';
          const seen = this.seen.get(machineId);
          const itself = key === undefined || (seen !== undefined && b64(seen.machineKey) === key);
          return without && itself && this.answers.get(machineId) === true;
        };
        for (const id of allMade(accountId)) {
          const [credentialId, made] = [decodeBase64Url(id), madeFor(accountId, id)];
          if (this.isKnown(credentialId)) dropMade(accountId, id);
          else if (made !== null && this.listed !== null) {
            const all = [...this.everyone, ...made.machines];
            if (all.every(past)) this.tell(credentialId, decodeBase64Url(made.lockId));
          }
        }
        if (chain !== null && this.listed?.size && this.everyone.every(past))
          for (const { credentialId } of this.spent) this.tell(credentialId, chain.state.lockId);
      }),
    );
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
      if ((await this.consult(machineId)) === null) throw this.silence(machineId);
      const stands = await this.brought(machineId);
      if (stands === 'unlocked' || stands === 'never') return 'off';
      throw this.stopAt(machineId, stands);
    }
    // What it said in another session will not do: it may have another key to seal to since, or have taken
    // a Change that ended this browser's pass, and the tab could not find out.
    if (!this.believed(machineId)) await this.consult(machineId);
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
    if (this.on || this.mislaid) return !this.mayRetire;
    return this.inForce || (this.chain === null && this.shown.length > 0);
  }

  async look(machines: readonly MachineSummary[], each = false): Promise<'none' | 'locked' | 'silent'> {
    await this.ready();
    const there = machines.filter((m) => m.online).map((m) => m.machine_id);
    this.away(new Set(there));
    if (machines.length > 0 && there.length === 0) return 'silent';
    const said = await this.lookAt(there, each);
    if (said === 'silent' && there.length > 0 && there.every((id) => this.outdated.has(id)))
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
    const asked = there.map((id) => this.consult(id));
    const one = new Promise<'locked'>((resolve) => {
      asked.forEach((p, i) => {
        p.then((s) => {
          // By this answer itself: another machine's may be from before.
          if (s === null || s.report.state === 'off' || !this.trusted(there[i] ?? '')) return;
          if (this.said(true) === 'locked') resolve('locked');
        }).catch(() => {});
      });
    });
    const all = Promise.all(asked).then((a) => {
      const heard = a.filter((s, i) => s !== null && (!each || this.trusted(there[i] ?? ''))).length;
      return this.said(heard === a.length || (!each && heard > 0));
    });
    return Promise.race([one, all]);
  }

  // Whoever is not there cannot be asked, and what it said before is no answer any more.
  private away(there: ReadonlySet<string>): void {
    this.up = there;
    for (const said of [this.answers, this.outdated])
      for (const id of [...said.keys()]) if (!there.has(id)) said.delete(id);
    this.draw();
  }

  online(machines: readonly MachineSummary[]): void {
    const up = new Set(machines.filter((m) => m.online).map((m) => m.machine_id));
    const were = this.up;
    this.up = up;
    this.listed = new Set(machines.filter((m) => m.status !== 'revoked').map((m) => m.machine_id));
    const run = async () => {
      await this.loaded;
      if (this.over) return;
      this.away(up);
      const due = (id: string) => were?.has(id) !== true || this.now() - (this.asked.get(id) ?? 0) >= AGAIN_S;
      await this.send(this.wanted(up).filter(due));
      await this.hark(up);
    };
    run().catch(() => {});
  }

  private async hark(up: ReadonlySet<string>): Promise<void> {
    const since = (at: number | undefined) => this.now() - (at ?? 0);
    const due = [...up].filter((id) => {
      const m = this.known.get(id);
      if (!this.on || m === undefined || !['locked', 'behind'].includes(this.placed(m))) return false;
      const heard = this.trusted(id) && since(this.seen.get(id)?.at) < NEWS_S;
      return !heard && since(this.asked.get(id)) >= AGAIN_S;
    });
    await Promise.all(due.map((id) => this.consult(id).catch(() => null)));
  }

  // Of the machines that are there: those that have not signed for everything this browser holds signed,
  // those it has heard nothing from since Lock is on, such as one that was off at the time; and all it
  // knows while a Change is on its way, or while a person may press Unlock and none has answered yet.
  private wanted(ids: ReadonlySet<string>): string[] {
    const all = this.due !== null || (this.on && !this.live && !this.checked);
    return [...ids].filter((id) => {
      if (all && this.known.has(id)) return true;
      const stands = this.chain === null ? null : this.where(id);
      const m = this.known.get(id);
      if (m !== undefined && this.lacksNames(m)) return true;
      return stands === 'behind' || (this.on && stands === 'unknown' && !this.outdated.has(id));
    });
  }

  forNew(): { id: Uint8Array; head: Uint8Array } | null {
    if (this.on && this.chain !== null) return { id: this.chain.state.lockId, head: headOf(this.chain) };
    // Not read yet is not "no lock".
    if (this.unread || !this.hasRead || this.state === 'locked') throw new LockStop('unlock');
    return null;
  }

  async added(machineId: string, key: Uint8Array, keyVersion: number): Promise<void> {
    await this.ready();
    if (!this.on) return;
    await this.turn(async () => {
      const pin = this.known.get(machineId);
      if (pin !== undefined && !this.holds(pin, { machineKey: key, keyVersion }))
        throw new LockStop('identity');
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
    lockId: this.known.get(machineId)?.lockId ?? null,
    head: null,
    at: 0,
  });

  async trust(machineId: string, code: string): Promise<boolean> {
    await this.ready();
    const s = await this.consult(machineId);
    if (s === null) throw this.silence(machineId);
    const plain = (x: string) => x.toUpperCase().replace(/[^A-Z2-7]/g, '');
    if (plain(code) !== plain(await humanFingerprint(s.machineKey))) return false;
    if (this.believed(machineId)) await this.vouch(machineId);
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
