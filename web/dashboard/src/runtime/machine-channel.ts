// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What the dashboard asks a machine itself, over a connection to it: one connection a machine,
// however much is asked. An open pane of one of its terminals carries it where there is one. Else
// one hidden connection does, on a permit that lists the machine's agent sessions and opens
// nothing. One of its running terminals lends that connection's frame its origin.
//
// The control plane sees such a connection being arranged, as it does a pane's, and nothing that
// goes over it. So none is made unless something here is asked for, and all of them end when the
// page has been hidden for HIDDEN_MS, or was asleep that long.

import type { MachineSummary, TerminalItem } from '@/api/types';
import { newerEngineNeeded } from '@/lib/engine-features';
import type { InventoryStore } from '@/lib/inventory';
import type { Stop } from '@/lock/stop';
import type { ConnectionLock } from '@/lock/tab';
import type { FrameHost, MachineKind, MachineSaid } from './frame-host';
import type { ConnSnapshot, ConnStatus, ResourceConnection } from './connection';
import type { FramedTab, MachineConnection, Workspaces } from './workspace';

// The relay gives a user only so many places at once, for all their pages, and each connection holds
// some even where it goes direct. More than this many hidden ones of one page could leave a pane the
// user opens without.
export const MOST = 4;
// On a page that opens panes as it loads, they go first, and may carry what is asked. One that sends
// the browser on to another page is gone by then. A terminal that was not there before is most often
// opened by whoever made it, and its pane goes first too.
export const START_MS = 3_000;
export const HIDDEN_MS = 5 * 60_000;
export const RETRY_MS = 2 * 60_000;
export const RETRY_MAX_MS = 15 * 60_000;
// A connection open this long was a good one: the next failure is a first.
const GOOD_MS = 60_000;

// waiting: no connection yet, or none at the moment. failed: one could not be made, and another is
// tried later. stopped: none is tried until something is put right, since it is not the machine it
// should be, Lock does not go on with it, or this page is too old; or access to it was revoked, and
// then one is tried later. locked: Lock does not go on with it, and what it wants is the passkey.
// limit: none is made while as many as may be are open. old: its engine takes none but a pane's.
export type ChannelState = 'waiting' | 'open' | 'failed' | 'stopped' | 'locked' | 'limit' | 'old';

export interface Asker<K extends MachineKind> {
  // In the order the machine said it; what was said last, at once, where another has asked before.
  said: (m: MachineSaid[K]) => void;
  // Called on every change. What was said holds only while it is open.
  is: (state: ChannelState) => void;
}

type AnyAsker = Asker<MachineKind>;

// When a machine is to be looked at again: at a time, or once something subscribed to here changes.
type Next = number | 'change';

interface Carrier {
  readonly host: Pick<FrameHost, 'ask'>;
  readonly conn: Pick<ResourceConnection, 'snapshot' | 'subscribe' | 'close' | 'start'>;
  // Made here, and not a pane's.
  readonly own: boolean;
  readonly lock?: Pick<ConnectionLock, 'changed'>;
  readonly off: () => void;
  openAt: number | null;
}

interface Line {
  readonly machineId: string;
  readonly askers: Map<MachineKind, Set<AnyAsker>>;
  readonly said: Map<MachineKind, MachineSaid[MachineKind]>;
  carrier: Carrier | null;
  state: ChannelState;
  making: boolean;
  retryAt: number;
  retryMs: number;
  // The last try came to nothing, which stands while the next is under way.
  failed: boolean;
}

const WAITS: ReadonlySet<ConnStatus> = new Set<ConnStatus>(['loading', 'connecting']);
// Asking again would only be answered the same until the page is loaded again.
const NEVER_AGAIN: ReadonlySet<ConnStatus> = new Set<ConnStatus>(['identity_failed', 'stale']);

// Lock's stops that time may cure. After any other, a machine waits for what a pane stopped so waits for.
const PASSING: ReadonlySet<Stop> = new Set<Stop>(['silent', 'busy']);

// A page too old is not among these: it says nothing of the machine.
function stopOf({ status, lock, revoked }: ConnSnapshot): 'locked' | 'stopped' | null {
  if (lock === 'unlock') return 'locked';
  const stopped =
    status === 'identity_failed' || revoked === true || (lock !== undefined && !PASSING.has(lock));
  return stopped ? 'stopped' : null;
}

export interface MachineChannelsDeps {
  workspace: Pick<Workspaces, 'snapshot' | 'subscribe' | 'signal'> & {
    machineConnection: (
      machineId: string,
      terminal: TerminalItem,
      revive: () => boolean,
    ) => Promise<MachineConnection | null>;
  };
  inventory: Pick<InventoryStore, 'subscribe' | 'getSnapshot'>;
  startLate: boolean;
}

export class MachineChannels {
  private readonly lines = new Map<string, Line>();
  // The panes whose own terminal has ended: their connection can say nothing more.
  private readonly spent = new WeakSet<object>();
  // Each pane's connection, with what stops it.
  private readonly stops = new WeakMap<object, ReturnType<typeof stopOf>>();
  // The machines not gone back to, for as long as the page lives: a line is gone with its last
  // asker, and a machine that goes away and comes back is asked for anew.
  private readonly never = new Set<string>();
  // The machines Lock keeps this from, each with what ends the wait for that to be put right.
  private readonly held = new Map<string, { was: Stop; off: () => void }>();
  // The machines the control plane gave no permit for past its limits, until when none is asked for,
  // and how long that was; kept as those above are, for nothing here makes the limit end sooner.
  private readonly limited = new Map<string, { until: number; ms: number }>();
  // The machines it called too old, by the engine they had then.
  private readonly old = new Map<string, string | undefined>();
  // The terminals of each machine since its list was first read, and when each came to be on it.
  private readonly seen = new Map<string, Map<string, number>>();
  private readonly paneOffs = new Map<ResourceConnection, () => void>();
  private readonly offs: (() => void)[] = [];
  private readonly startAt: number;
  private hiddenAt: number | null = null;
  private asleep: boolean;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  private settling = false;
  private again = false;
  private over = false;

  constructor(private readonly d: MachineChannelsDeps) {
    this.startAt = d.startLate ? Date.now() + START_MS : 0;
    this.asleep = document.visibilityState !== 'visible';
    const settle = () => this.settle();
    this.offs.push(d.workspace.subscribe(settle), d.inventory.subscribe(settle));
    document.addEventListener('visibilitychange', this.onVisibility);
    this.offs.push(() => document.removeEventListener('visibilitychange', this.onVisibility));
    if (d.workspace.signal.aborted) this.close();
    else {
      d.workspace.signal.addEventListener('abort', this.close);
      this.offs.push(() => d.workspace.signal.removeEventListener('abort', this.close));
    }
  }

  // Until the returned function is called.
  ask<K extends MachineKind>(machineId: string, kind: K, asker: Asker<K>): () => void {
    let line = this.lines.get(machineId);
    if (line === undefined) {
      line = {
        machineId,
        askers: new Map(),
        said: new Map(),
        carrier: null,
        state: 'waiting',
        making: false,
        retryAt: 0,
        retryMs: RETRY_MS,
        failed: false,
      };
      this.lines.set(machineId, line);
    }
    const at = line;
    const a = asker as unknown as AnyAsker;
    let set = at.askers.get(kind);
    if (set === undefined) at.askers.set(kind, (set = new Set()));
    set.add(a);
    if (set.size === 1) this.listen(at, kind);
    asker.is(at.state);
    const before = at.said.get(kind) as MachineSaid[K] | undefined;
    if (before !== undefined) asker.said(before);
    this.settle();
    return () => {
      const all = at.askers.get(kind);
      if (all?.delete(a) !== true) return;
      if (all.size === 0) {
        at.askers.delete(kind);
        at.said.delete(kind);
        at.carrier?.host.ask(kind, null);
      }
      this.settle();
    };
  }

  close = (): void => {
    if (this.over) return;
    this.over = true;
    for (const off of this.offs) off();
    for (const off of this.paneOffs.values()) off();
    this.paneOffs.clear();
    if (this.timer !== null) clearTimeout(this.timer);
    if (this.hideTimer !== null) clearTimeout(this.hideTimer);
    for (const { off } of this.held.values()) off();
    this.held.clear();
    for (const line of this.lines.values()) this.drop(line, 'signout');
    this.lines.clear();
  };

  private readonly onVisibility = (): void => {
    if (document.visibilityState !== 'visible') {
      this.hiddenAt ??= Date.now();
      this.hideTimer ??= setTimeout(() => this.sleep(), HIDDEN_MS);
      return;
    }
    if (this.hideTimer !== null) clearTimeout(this.hideTimer);
    this.hideTimer = null;
    // The timer of a page that was itself asleep has not run: its connections are as old.
    if (this.hiddenAt !== null && Date.now() - this.hiddenAt >= HIDDEN_MS) this.sleep();
    this.hiddenAt = null;
    this.asleep = false;
    this.settle();
  };

  private sleep(): void {
    this.asleep = true;
    this.settle();
  }

  private listen(line: Line, kind: MachineKind): void {
    const c = line.carrier;
    if (c === null || (c.own && c.openAt === null)) return;
    c.host.ask(kind, (m) => {
      if (line.carrier !== c) return;
      if (m.s === 'ended') {
        this.ended(line, c);
        return;
      }
      line.said.set(kind, m);
      for (const a of [...(line.askers.get(kind) ?? [])]) a.said(m);
    });
  }

  private ended(line: Line, c: Carrier): void {
    if (c.own) this.fail(line, 'failed');
    else {
      // Its terminal has ended, so another connection has to carry it.
      this.spent.add(c.host);
      this.drop(line);
    }
    this.settle();
  }

  private fail(line: Line, state: ChannelState): void {
    line.retryAt = Date.now() + line.retryMs;
    line.retryMs = Math.min(line.retryMs * 2, RETRY_MAX_MS);
    line.failed = true;
    this.drop(line);
    this.is(line, state);
  }

  private take(line: Line, c: Omit<Carrier, 'off' | 'openAt'>): void {
    this.drop(line);
    line.carrier = { ...c, off: c.conn.subscribe(() => this.settle()), openAt: null };
    for (const kind of line.askers.keys()) this.listen(line, kind);
  }

  private drop(line: Line, why: 'user' | 'signout' = 'user'): void {
    const c = line.carrier;
    line.carrier = null;
    line.said.clear();
    if (c === null) return;
    c.off();
    for (const kind of line.askers.keys()) c.host.ask(kind, null);
    if (!c.own) return;
    c.conn.close(why);
    // A machine already looked at in this round may be waiting for the place this frees.
    this.again = true;
  }

  private is(line: Line, state: ChannelState): void {
    if (state !== 'open') line.said.clear();
    if (line.state === state) return;
    line.state = state;
    for (const set of [...line.askers.values()]) for (const a of [...set]) a.is(state);
  }

  private settle(): void {
    if (this.over) return;
    // Closing or asking changes what this is called for.
    if (this.settling) {
      this.again = true;
      return;
    }
    this.settling = true;
    let now: number;
    let next: Next[];
    try {
      do {
        now = Date.now();
        this.again = false;
        this.watchPanes();
        this.watchTerminals(now);
        next = [...this.lines.values()].map((line) => this.settleLine(line, now));
      } while (this.again && !this.over);
    } finally {
      this.settling = false;
    }
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    const at = Math.min(...next.filter((n) => n !== 'change'));
    if (at < Infinity && !this.over) this.timer = setTimeout(() => this.settle(), at - now);
  }

  // Every pane's connection, so that one that opens or ends is seen at once.
  private watchPanes(): void {
    const now = new Set<ResourceConnection>();
    if (this.lines.size > 0)
      for (const t of this.d.workspace.snapshot.tabs) if (t.idle === null) now.add(t.conn);
    for (const [conn, off] of this.paneOffs)
      if (!now.has(conn)) {
        off();
        this.paneOffs.delete(conn);
      }
    for (const conn of now)
      if (!this.paneOffs.has(conn))
        this.paneOffs.set(
          conn,
          conn.subscribe(() => this.settle()),
        );
  }

  private watchTerminals(now: number): void {
    const { resources, terminals } = this.d.inventory.getSnapshot();
    const first = new Set<string>();
    for (const [id, read] of Object.entries(resources))
      if (read.state === 'ok' && !this.seen.has(id)) {
        first.add(id);
        this.seen.set(id, new Map());
      }
    for (const { machine, item } of terminals) {
      const seen = this.seen.get(machine.machine_id);
      if (seen?.has(item.ref.id) === false)
        seen.set(item.ref.id, first.has(machine.machine_id) ? -Infinity : now);
    }
  }

  private settleLine(line: Line, now: number): Next {
    if (line.askers.size === 0) {
      this.drop(line);
      if (!line.making) this.lines.delete(line.machineId);
      return 'change';
    }
    if (this.asleep) {
      this.drop(line);
      this.is(line, 'waiting');
      return 'change';
    }
    const stop = this.paneStopped(line);
    if (stop !== null) {
      this.drop(line);
      this.is(line, stop);
    }
    const panes = this.panesOf(line);
    const open = panes.filter((t) => t.conn.snapshot.status === 'open');
    const mine = line.carrier?.own === false ? open.find((t) => t.host === line.carrier?.host) : undefined;
    const pane = mine ?? open[0];
    if (pane !== undefined) {
      if (mine === undefined) this.take(line, { host: pane.host, conn: pane.conn, own: false });
      // Lock let the pane through.
      this.held.get(line.machineId)?.off();
      this.held.delete(line.machineId);
      line.retryAt = 0;
      line.retryMs = RETRY_MS;
      line.failed = false;
      this.is(line, 'open');
      return 'change';
    }
    if (line.carrier?.own === false) this.drop(line);
    if (this.paneNeedsRelay()) {
      this.drop(line);
      this.is(line, 'waiting');
      return 'change';
    }
    if (line.carrier !== null) return this.settleOwn(line, line.carrier, panes.length > 0);
    const [state, next] = this.make(line, panes.length > 0, now);
    this.is(line, state);
    return next;
  }

  // The user's own terminals of that machine: a guest's pane and an app's may ask a machine nothing.
  private terminalsOf(line: Line) {
    return this.d.workspace.snapshot.tabs.filter(
      (t): t is FramedTab =>
        t.idle === null &&
        t.guest === undefined &&
        t.machineId === line.machineId &&
        t.ref.kind === 'terminal',
    );
  }

  // What a pane was stopped by since the last look.
  private paneStopped(line: Line): ReturnType<typeof stopOf> {
    let found: ReturnType<typeof stopOf> = null;
    for (const { conn } of this.terminalsOf(line)) {
      const stop = stopOf(conn.snapshot);
      if (stop !== null && stop !== this.stops.get(conn)) found = stop;
      this.stops.set(conn, stop);
    }
    return found;
  }

  // Open here or on their way to it.
  private panesOf(line: Line) {
    return this.terminalsOf(line).flatMap((t) => {
      const { status } = t.conn.snapshot;
      if (status !== 'open') this.spent.delete(t.host);
      return (status === 'open' || WAITS.has(status)) && !this.spent.has(t.host) ? [t] : [];
    });
  }

  // A pane that only the relay can carry goes before a list: the places held here are free again by
  // the time it tries the relay once more. A guest's pane has places of its own.
  private paneNeedsRelay(): boolean {
    return this.d.workspace.snapshot.tabs.some((t) => {
      if (t.idle !== null || t.guest !== undefined) return false;
      const { status, needsRelay } = t.conn.snapshot;
      return needsRelay === true && WAITS.has(status);
    });
  }

  private settleOwn(line: Line, c: Carrier, paneComing: boolean): Next {
    const { status, lock, refused } = c.conn.snapshot;
    if (status === 'open') {
      this.limited.delete(line.machineId);
      if (c.openAt === null) {
        c.openAt = Date.now();
        for (const kind of line.askers.keys()) this.listen(line, kind);
      }
      line.failed = false;
      this.is(line, 'open');
      return 'change';
    }
    if (c.openAt !== null && Date.now() - c.openAt >= GOOD_MS) line.retryMs = RETRY_MS;
    if (WAITS.has(status)) {
      // Asked again once it is open: what was said before belongs to the attempt that is over.
      if (c.openAt !== null) for (const kind of line.askers.keys()) c.host.ask(kind, null);
      c.openAt = null;
      this.is(line, line.failed && !paneComing ? 'failed' : 'waiting');
      return 'change';
    }
    if (refused?.code === 'engine_outdated') {
      const machine = this.d.inventory.getSnapshot().active.find((m) => m.machine_id === line.machineId);
      this.old.set(line.machineId, machine?.engine_version);
      this.drop(line);
      this.is(line, 'old');
      return 'change';
    }
    if (refused?.code === 'rate_limited') {
      const until = this.limit(line.machineId, refused.retryAfter);
      this.drop(line);
      this.is(line, line.failed && !paneComing ? 'failed' : 'waiting');
      return until;
    }
    const never = NEVER_AGAIN.has(status);
    if (never) this.never.add(line.machineId);
    if (lock !== undefined && !PASSING.has(lock)) this.hold(line.machineId, lock, c);
    this.fail(line, stopOf(c.conn.snapshot) ?? (never ? 'stopped' : 'failed'));
    return line.retryAt;
  }

  // As long as it said, and a little more so that pages refused together do not ask together. Refused
  // again after that, it is asked later and later, as a machine that fails is.
  private limit(machineId: string, retryAfter: number | null): number {
    const before = this.limited.get(machineId);
    const ms = before === undefined ? 0 : Math.min(Math.max(before.ms * 2, RETRY_MS), RETRY_MAX_MS);
    const said = retryAfter === null ? RETRY_MS : retryAfter * 1000 * (1 + 0.2 * Math.random());
    const until = Date.now() + Math.max(ms, said);
    this.limited.set(machineId, { until, ms });
    return until;
  }

  private hold(machineId: string, was: Stop, c: Carrier): void {
    this.held.get(machineId)?.off();
    const off = c.lock?.changed?.(was, () => {
      this.held.delete(machineId);
      const line = this.lines.get(machineId);
      if (line !== undefined) {
        line.retryAt = 0;
        line.retryMs = RETRY_MS;
        line.failed = false;
      }
      this.settle();
    });
    this.held.set(machineId, { was, off: off ?? (() => undefined) });
  }

  private make(line: Line, paneComing: boolean, now: number): [ChannelState, Next] {
    const machine = this.d.inventory.getSnapshot().active.find((m) => m.machine_id === line.machineId);
    if (machine?.online !== true) {
      // Back again, it is asked at once: what failed was the machine that went away.
      line.retryAt = 0;
      line.retryMs = RETRY_MS;
      line.failed = false;
      this.old.delete(line.machineId);
      return ['waiting', 'change'];
    }
    if (paneComing) return ['waiting', 'change'];
    if (this.isOld(machine)) return ['old', 'change'];
    const held = this.held.get(line.machineId);
    if (held?.was === 'unlock') return ['locked', 'change'];
    if (held !== undefined || this.never.has(line.machineId)) return ['stopped', 'change'];
    const notYet = line.failed ? 'failed' : 'waiting';
    if (line.making) return [notYet, 'change'];
    const from = Math.max(this.startAt, line.retryAt, this.limited.get(line.machineId)?.until ?? 0);
    if (now < from) return [notYet, from];
    const terminal = this.terminalOf(line, now);
    if (typeof terminal !== 'object') return ['waiting', terminal];
    const used = [...this.lines.values()].filter((l) => l.making || l.carrier?.own === true);
    if (used.length >= MOST) return ['limit', 'change'];
    line.making = true;
    this.d.workspace
      .machineConnection(line.machineId, terminal, () => !this.asleep && !this.over)
      .catch(() => null)
      .then((made) => {
        line.making = false;
        if (made === null) {
          line.failed = true;
          line.retryAt = Date.now() + line.retryMs;
        } else if (this.over || this.asleep || line.askers.size === 0 || line.carrier !== null) {
          made.conn.close();
        } else {
          this.take(line, { ...made, own: true });
          void made.conn.start(document.body);
        }
        this.settle();
      });
    return [notYet, 'change'];
  }

  private isOld({ machine_id, engine_version }: MachineSummary): boolean {
    if (newerEngineNeeded('sessionsPermit', engine_version) !== null) return true;
    return this.old.has(machine_id) && this.old.get(machine_id) === engine_version;
  }

  // One to lend a connection its origin, else when there may be one.
  private terminalOf(line: Line, now: number): TerminalItem | Next {
    let next: Next = 'change';
    for (const { machine, item } of this.d.inventory.getSnapshot().terminals) {
      if (machine.machine_id !== line.machineId || item.state !== 'running') continue;
      const free = (this.seen.get(line.machineId)?.get(item.ref.id) ?? -Infinity) + START_MS;
      if (free <= now) return item;
      next = next === 'change' ? free : Math.min(next, free);
    }
    return next;
  }
}
