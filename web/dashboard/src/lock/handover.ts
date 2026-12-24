// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Asking a machine for its lock, and handing it what it lacks: the one way that a part of a chain leaves this
// browser.

import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import type { LockTake } from '@/api/types';
import { askLock, OUTDATED, type AskDeps, type Hand } from './ask';
import { headOf, indexOf, type Chain } from './chain';
import { madeOn } from './changes';
import { LockError, same } from './codec';
import type { Machines, Seen } from './machines';
import { joined, sharesIn } from './report';
import type { KnownMachine } from './store';

// The Changes of one part, as text. All of it is sealed and written as text once more, and has to stay below
// what a request may be.
const MAX_PART = 32_000;
const MAX_PART_CHANGES = 64;
// No chain is longer than this many parts, whatever they are made up of.
const MAX_PARTS = 1300;

const NONE = new Uint8Array();
const b64 = encodeBase64Url;

// The page that asks, and what it makes of an answer.
export interface Page {
  now(): number;
  isOver(): boolean;
  chain(): Chain | null;
  judged(machineId: string, s: Seen | null): Promise<void>;
  // For the passkeys that open nothing any more, by what the machines say now.
  sweep(): void;
  brought(machineId: string): Promise<unknown>;
  draw(): void;
}

export interface Lacking {
  to: KnownMachine & { lockKey: Uint8Array };
  whole: Chain;
  // The number of the state that it has of it. Null where it has none, and says nothing of what it was given.
  at: number | null;
}

// Of whole, what comes after its state number at, as much as fits.
function partOf(whole: Chain, at: number, withFirst: boolean): { take: LockTake; end: number } {
  const lock = withFirst ? { first: b64(whole.first), genesis: b64(whole.genesis) } : null;
  const changes: string[] = [];
  let size = lock === null ? 0 : lock.first.length + lock.genesis.length;
  for (const c of whole.changes.slice(at)) {
    const text = b64(c);
    if ((size > 0 && size + text.length > MAX_PART) || changes.length === MAX_PART_CHANGES) break;
    size += text.length;
    changes.push(text);
  }
  const end = at + changes.length;
  return { take: { head: b64(whole.heads[end] ?? NONE), changes, ...lock }, end };
}

export class Handover {
  private readonly asking = new Map<string, Promise<Seen | null>>();
  private readonly bringing = new Map<string, Promise<unknown>>();

  constructor(
    private readonly d: AskDeps,
    private readonly machines: Machines,
    private readonly page: Page,
  ) {}

  get isAsking(): boolean {
    return this.asking.size > 0;
  }

  // For what has only just changed: an answer under way may be from before that.
  async anew(machineId: string): Promise<Seen | null> {
    await this.asking.get(machineId)?.catch(() => {});
    return this.consult(machineId);
  }

  // One asking at a time for each machine; whoever comes meanwhile gets its answer.
  consult(machineId: string): Promise<Seen | null> {
    const running = this.asking.get(machineId);
    if (running !== undefined) return running;
    this.machines.setAsked(machineId, this.page.now());
    const p = this.ask(machineId).finally(() => {
      if (this.asking.get(machineId) === p) this.asking.delete(machineId);
      if (!this.page.isOver() && this.asking.size === 0) this.page.draw();
    });
    // Whatever it was asked for: what it lacks is signed, and goes to it now that it is there.
    p.then(
      (s) => {
        if (s !== null) this.page.brought(machineId).catch(() => {});
      },
      () => {},
    );
    this.asking.set(machineId, p);
    if (this.asking.size === 1) this.page.draw();
    return p;
  }

  async ask(machineId: string, hand?: Hand): Promise<Seen | null> {
    const ours = this.page.chain();
    let s = await this.read(machineId, ours?.state.seq ?? 0, hand);
    // Of another lock its Changes say nothing without what it began with.
    if (s !== null && ours !== null && s.report.lock_id !== undefined)
      if (s.report.lock_id !== b64(ours.state.lockId)) s = await this.read(machineId, 0);
      else if (this.parted(machineId, ours, s)) {
        const all = await this.read(machineId, 0);
        if (all !== null && same(all.machineKey, s.machineKey))
          s = { ...all, report: joined(s.report, all.report) };
      }
    if (this.page.isOver()) return null;
    await this.page.judged(machineId, s);
    this.page.sweep();
    return this.page.isOver() ? null : s;
  }

  // It took other Changes than those kept here, and which passkeys they left there is not known yet.
  private parted(machineId: string, ours: Chain, { report: r, changes }: Seen): boolean {
    if (r.state !== 'on' || r.head === undefined) return false;
    const head = decodeBase64Url(r.head);
    if (indexOf(ours, head) >= 0) return false;
    const m = this.machines.at(machineId).pin;
    if (m?.branch !== undefined && m.head !== null && same(m.head, head)) return false;
    const [next] = changes;
    try {
      return next === undefined || !same(madeOn(next), headOf(ours));
    } catch (e) {
      if (e instanceof LockError) return true;
      throw e;
    }
  }

  // All parts of one report, from the Change after number from. Null for none that is whole.
  private async read(machineId: string, from: number, hand?: Hand): Promise<Seen | null> {
    let whole: Seen | null = null;
    for (let n = 0, at = from; n < MAX_PARTS && !this.page.isOver(); n++) {
      const a = await askLock(this.d, machineId, at, n === 0 ? hand : undefined);
      this.machines.setOutdated(machineId, a === OUTDATED);
      if (a === OUTDATED || a === null) return null;
      const changes = (a.report.changes ?? []).map(decodeBase64Url);
      if (whole === null) {
        const { report, machineKey, keyVersion } = a;
        const told = sharesIn(undefined);
        whole = { machineKey, keyVersion, report, changes, from, at: this.page.now(), told };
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

  // One hand-over at a time to each machine, the next for what is still missing then.
  async inTurn<T>(machineId: string, fn: () => Promise<T>): Promise<T> {
    const before = this.bringing.get(machineId) ?? Promise.resolve();
    const p = before.catch(() => {}).then(fn);
    this.bringing.set(machineId, p);
    try {
      return await p;
    } finally {
      if (this.bringing.get(machineId) === p) this.bringing.delete(machineId);
    }
  }

  // Part by part, and before each one lacking() says what of: null for nothing more. ended: the machine had
  // that lock taken off, and takes it no more.
  async handOver(
    machineId: string,
    lacking: () => Promise<Lacking | null>,
    again = true,
  ): Promise<'done' | 'ended' | 'stopped'> {
    let given: number | null = null;
    for (let n = 0; n < MAX_PARTS; n++) {
      const lacks = await lacking();
      if (lacks === null) return 'stopped';
      const { to, whole, at } = lacks;
      const from: number = at ?? given ?? 0;
      // The lock itself goes in the first part, which may have no room for a Change beside it.
      const withFirst = at === null && given === null;
      if (from === whole.changes.length && !withFirst) return 'done';
      const { take, end } = partOf(whole, from, withFirst);
      const s = await this.ask(machineId, { lockKey: to.lockKey, keyVersion: to.keyVersion, take });
      if (s === null) return 'stopped';
      const { refused, head, seq } = s.report;
      if (refused === 'ended') return 'ended';
      const isGap = refused === 'gap';
      if (at !== null) {
        if (refused !== undefined || head === b64(to.head ?? NONE)) return 'stopped';
      } else if (to.state === 'joining') {
        // It says so to each part before the one with the head it was added with.
        if (isGap && end > from && end < whole.changes.length) given = end;
        else if (refused !== undefined || seq === undefined) return 'stopped';
      } else {
        // It keeps what it was given in memory only, and has lost it: once more from the start.
        if (isGap && !withFirst && again) return this.handOver(machineId, lacking, false);
        if (refused !== undefined) return 'stopped';
        given = end;
      }
    }
    return 'stopped';
  }
}
