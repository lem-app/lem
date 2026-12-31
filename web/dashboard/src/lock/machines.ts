// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What this browser knows of each machine, one record for each, and who said it: the machine under its key, the
// control plane, or this browser itself.

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import type { LockReport } from '@/api/types';
import { indexOf, type OwnChain } from './chain';
import { same } from './codec';
import type { toldIn } from './report';
import type { KnownMachine } from './store';

// Where a machine stands beside the lock kept here, which decides what it is handed and what stops a pane.
// A person sees three words of it.
export type Where =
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
export interface Seen {
  machineKey: Uint8Array;
  keyVersion: number;
  report: LockReport;
  // What comes after the state number it was asked from.
  changes: Uint8Array[];
  from: number;
  at: number;
  // Made once for each report, so that a new one can be told from the last.
  told: ReturnType<typeof toldIn>;
}

type Signer = Pick<Seen, 'machineKey' | 'keyVersion'>;

// What a record holds that others are asked by. The first of several is offered, asked or shown first.
interface Facts {
  // Kept from visit to visit: its key, and what it last signed with it.
  pin: KnownMachine | null;
  // Its last answer on this visit, under whatever key.
  heard: Seen | null;
  // Whether it answered when it was last asked.
  answered: boolean | null;
  // The control plane's word.
  online: boolean;
  listed: boolean;
}

export interface Machine extends Facts {
  // The control plane says that it is too old for Lock. That names a row and explains why nothing was signed.
  outdated: boolean;
  // When this browser last asked it.
  askedAt: number | null;
  // The lock it showed last under each key, to a browser that holds none.
  showed: { by: string; lockId: Uint8Array }[];
}

interface Kept extends Machine {
  // Which came first to have each fact.
  turns: Map<keyof Facts, number>;
}

// The lock kept here, and those that others took the place of.
interface Locks {
  chain: OwnChain | null;
  ended: readonly OwnChain[];
}

// How good a word is. last: what it last signed under its pin, on any visit, whoever has answered since. held:
// the same, and where another key answered in its place on this visit, that. visit: signed since this page
// opened, under the key it is held to. now: that, and it answered when it was last asked. anyone: what was
// answered for it on this visit, under whatever key.
type Strength = 'last' | 'held' | 'visit' | 'now' | 'anyone';

const SETS = {
  known: ['pin'],
  heard: ['heard'],
  listed: ['listed'],
  'known or listed': ['pin', 'listed'],
  'known or online': ['pin', 'online'],
  'known or answered': ['pin', 'answered'],
  online: ['online'],
} as const satisfies Record<string, readonly (keyof Facts)[]>;

export type Of = keyof typeof SETS | 'listed, else known' | readonly string[];

type Silence = 'yes' | 'no' | 'left out';

export interface Which {
  of: Of;
  by: Strength;
  // What a machine counts as that has no word this good, and one of those that is called too old for Lock.
  silent: Silence;
  tooOld: Silence;
}

export interface Question extends Which {
  // The answer where no machine counts.
  nobody: boolean;
  // Without such a list of the machines the answer is no.
  list: 'not needed' | 'read' | 'not empty';
}

export interface Said {
  id: string;
  where: Where;
  pin: KnownMachine | null;
  // What it said on this visit. Another key's word is here only where anyone's was asked for.
  heard: Seen | null;
}

type Is = (m: Said) => boolean;

const NOTHING: Facts = { pin: null, heard: null, answered: null, online: false, listed: false };
const fresh = (): Kept => ({ ...NOTHING, outdated: false, askedAt: null, showed: [], turns: new Map() });
const signer = (s: Signer): string => `${s.keyVersion} ${encodeBase64Url(s.machineKey)}`;

export const holds = (m: Signer, s: Signer): boolean =>
  m.keyVersion === s.keyVersion && same(m.machineKey, s.machineKey);

export class Machines {
  private readonly records = new Map<string, Kept>();
  private turns = 0;
  // No list yet is not an empty one.
  private hasList = false;
  private hasOnline = false;

  constructor(private readonly locks: () => Locks) {}

  at(id: string): Readonly<Machine> {
    return this.records.get(id) ?? fresh();
  }

  private record(id: string): Kept {
    const m = this.records.get(id) ?? fresh();
    this.records.set(id, m);
    return m;
  }

  private put<F extends keyof Facts>(id: string, fact: F, value: Facts[F]): void {
    const m: Kept = this.record(id);
    const facts: Facts = m;
    facts[fact] = value;
    if (!m.turns.has(fact)) m.turns.set(fact, ++this.turns);
  }

  private drop(m: Kept, ...facts: (keyof Facts)[]): void {
    for (const fact of facts) {
      Object.assign(m, { [fact]: NOTHING[fact] });
      m.turns.delete(fact);
    }
  }

  private anew(fact: 'online' | 'listed', ids: Iterable<string>): void {
    for (const m of this.records.values()) this.drop(m, fact);
    for (const id of ids) this.put(id, fact, true);
  }

  load(pins: readonly KnownMachine[]): void {
    for (const m of this.records.values()) this.drop(m, 'pin');
    for (const pin of pins) this.pin(pin);
  }

  pin(pin: KnownMachine): void {
    this.put(pin.machineId, 'pin', pin);
  }

  hear(id: string, s: Seen): void {
    this.put(id, 'heard', s);
  }

  setAnswered(id: string, whether: boolean): void {
    this.put(id, 'answered', whether);
  }

  setAsked(id: string, at: number): void {
    this.record(id).askedAt = at;
  }

  setOutdated(id: string, is: boolean): void {
    this.record(id).outdated = is;
  }

  show(id: string, s: Signer, lockId: Uint8Array | null): void {
    const m = this.record(id);
    const by = signer(s);
    m.showed = m.showed.filter((x) => x.by !== by);
    if (lockId !== null) m.showed.push({ by, lockId });
  }

  shows(lockId: Uint8Array): boolean {
    return [...this.records.values()].some((m) => m.showed.some((x) => same(x.lockId, lockId)));
  }

  showNone(): void {
    for (const m of this.records.values()) m.showed = [];
  }

  setOnline(ids: Iterable<string>): void {
    this.hasOnline = true;
    this.anew('online', ids);
  }

  setListed(ids: Iterable<string>): void {
    this.hasList = true;
    this.anew('listed', ids);
  }

  // Not said before there is a list to go by.
  isUnlisted(id: string): boolean {
    return this.hasList && !this.at(id).listed;
  }

  // Whoever is not there cannot be asked, and what it said before is no answer any more.
  away(there: ReadonlySet<string>): void {
    this.setOnline(there);
    for (const [id, m] of this.records) {
      if (there.has(id)) continue;
      this.drop(m, 'answered');
      m.outdated = false;
    }
  }

  // Whether it is there and on the list is not this browser's to forget.
  forget(id: string): void {
    const m = this.record(id);
    this.drop(m, 'pin', 'heard', 'answered');
    m.outdated = false;
    m.askedAt = null;
    m.showed = [];
  }

  close(): void {
    for (const m of this.records.values()) this.drop(m, 'pin', 'heard');
    this.showNone();
  }

  // Before a list says who is there, nobody is away.
  isAway(id: string): boolean {
    return this.hasOnline && !this.at(id).online;
  }

  // The key that signed this machine's last report is the one this browser holds it to.
  believed(id: string): boolean {
    const { pin, heard } = this.at(id);
    return pin !== null && heard !== null && holds(pin, heard);
  }

  // The first key a machine is seen with is taken for its own. Only another one, later, is not.
  trusted(id: string): boolean {
    return this.at(id).pin === null || this.believed(id);
  }

  where(id: string): Where {
    const { pin, heard } = this.at(id);
    if (pin === null) {
      if (heard === null) return 'unknown';
      return heard.report.state === 'off' ? 'never' : 'other';
    }
    return heard !== null && !this.believed(id) ? 'identity' : this.placed(id);
  }

  // By what this machine last signed, whoever has answered in its place since.
  placed(id: string): Where {
    const m = this.at(id).pin;
    if (m === null || m.at === 0) return 'unknown';
    if (m.state === 'unreadable' || m.state === 'unwritable') return m.state;
    const { chain } = this.locks();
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

  ours({ lockId }: KnownMachine): boolean {
    const { chain } = this.locks();
    return chain !== null && lockId !== null && same(lockId, chain.state.lockId);
  }

  // By two histories that were both checked, and hold another Change for one and the same state. A head this
  // browser does not know is no more than a machine's word, and may as well be ahead of the chain kept here.
  forked(m: KnownMachine): boolean {
    const here = m.branch && this.locks().chain?.heads[m.branch.at];
    return (
      this.placed(m.machineId) === 'fork' &&
      this.ours(m) &&
      here !== undefined &&
      !same(here, m.branch?.head ?? new Uint8Array())
    );
  }

  // Another took its place, and it is never gone back to.
  private gaveUp(lockId: Uint8Array): boolean {
    return this.locks().ended.some((c) => same(c.state.lockId, lockId));
  }

  // The lock this machine is still under, where that was turned off and another has taken its place.
  old(m: KnownMachine): OwnChain | null {
    const { lockId, head } = m;
    if (m.state !== 'on' || lockId === null) return null;
    const isIts = (c: OwnChain) => same(c.state.lockId, lockId) && !c.state.locked && indexOf(c, head) >= 0;
    return this.locks().ended.find(isIts) ?? null;
  }

  all(q: Question, is: Is): boolean {
    return this.settle(q, is, false);
  }

  some(q: Question, is: Is): boolean {
    return this.settle(q, is, true);
  }

  which(q: Which, is: Is): string[] {
    return [...this.answers(q, is)].filter((a) => a.is).map((a) => a.id);
  }

  private settle(q: Question, is: Is, by: boolean): boolean {
    if (q.list !== 'not needed' && !this.hasList) return false;
    if (q.list === 'not empty' && this.having('listed').length === 0) return false;
    let answer = q.nobody;
    for (const a of this.answers(q, is)) {
      if (a.is === by) return by;
      answer = !by;
    }
    return answer;
  }

  private *answers(q: Which, is: Is): Generator<{ id: string; is: boolean }> {
    for (const id of this.ids(q.of)) {
      const said = this.said(id, q.by);
      if (said !== null) yield { id, is: is(said) };
      else {
        const silence = this.at(id).outdated ? q.tooOld : q.silent;
        if (silence !== 'left out') yield { id, is: silence === 'yes' };
      }
    }
  }

  private said(id: string, by: Strength): Said | null {
    const { pin, heard, answered } = this.at(id);
    const isIts = this.trusted(id);
    const where = by === 'last' ? this.placed(id) : this.where(id);
    const said = { id, where, pin, heard: isIts || by === 'anyone' ? heard : null };
    if (by === 'last' || by === 'held') return where === 'unknown' ? null : said;
    return said.heard === null || (by === 'now' && answered !== true) ? null : said;
  }

  private ids(of: Of): readonly string[] {
    if (typeof of !== 'string') return of;
    if (of !== 'listed, else known') return [...new Set(SETS[of].flatMap((fact) => this.having(fact)))];
    const listed = this.having('listed');
    return listed.length > 0 ? listed : this.having('pin');
  }

  // Those with this fact, by who had it first.
  private having(fact: keyof Facts): string[] {
    return [...this.records]
      .filter(([, m]) => m.turns.has(fact))
      .sort(([, a], [, b]) => (a.turns.get(fact) ?? 0) - (b.turns.get(fact) ?? 0))
      .map(([id]) => id);
  }
}
