// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What the dashboard asks a machine itself, over a connection to it: one connection a machine,
// however much is asked. An open pane of one of its terminals carries it where there is one. Else
// one hidden connection does, made on the permit of one of its running terminals and attached to
// none.
//
// The control plane sees such a connection being arranged, as it does a pane's, and nothing that
// goes over it. Nor does the relay: hardly anything goes over it but what has just changed, so when
// a packet passes and how large it is would tell that something did, in sessions nobody has open.
// So it is a direct one or there is none: then the machine is heard only over a pane of it. And none is made unless something here is asked for, and all of them end when the
// page has been hidden for HIDDEN_MS, or was asleep that long.

import type { TerminalItem } from '@/api/types';
import type { InventoryStore } from '@/lib/inventory';
import type { FrameHost, MachineKind, MachineSaid } from './frame-host';
import type { ConnStatus, ResourceConnection } from './connection';
import type { MachineConnection, Workspaces } from './workspace';

// Of this page alone: a second window and a phone each keep as many again. They hold none of the
// places the relay gives a user, so however many pages are open, a pane the user opens finds them
// all. What this bounds is the rest: a frame each in this browser, and at each machine one of the
// connections it serves at a time.
export const MOST = 4;
// The panes of a page that is loading go first, and may carry what is asked.
export const START_MS = 3_000;
export const HIDDEN_MS = 5 * 60_000;
export const RETRY_MS = 2 * 60_000;
export const RETRY_MAX_MS = 15 * 60_000;
// A connection open this long was a good one: the next failure is a first.
const GOOD_MS = 60_000;
// The inventory may go on calling a terminal running that its machine says has ended.
export const ENDED_MS = 10 * 60_000;

// waiting: no connection yet, or none at the moment. failed: one could not be made, and another is
// tried later. pane: no direct path was found, so only a pane of the machine can carry it; another
// is tried later all the same. limit: none is made while as many as may be are open.
export type ChannelState = 'waiting' | 'open' | 'failed' | 'pane' | 'limit';

export interface Asker<K extends MachineKind> {
  // In the order the machine said it; what was said last, at once, where another has asked before.
  said: (m: MachineSaid[K]) => void;
  // Called on every change. What was said holds only while it is open.
  is: (state: ChannelState) => void;
}

type AnyAsker = Asker<MachineKind>;

interface Carrier {
  readonly host: Pick<FrameHost, 'ask'>;
  readonly conn: Pick<ResourceConnection, 'snapshot' | 'subscribe' | 'close' | 'start'>;
  // The terminal of a connection made here; null for a pane's.
  readonly terminal: string | null;
  readonly off: () => void;
  openAt: number | null;
}

interface Line {
  readonly machineId: string;
  readonly askers: Map<MachineKind, Set<AnyAsker>>;
  readonly said: Map<MachineKind, MachineSaid[MachineKind]>;
  readonly ended: Map<string, number>;
  carrier: Carrier | null;
  state: ChannelState;
  making: boolean;
  retryAt: number;
  retryMs: number;
  // What the last try came to: it stands while the next is under way, which mostly comes to the same.
  last: 'failed' | 'pane' | null;
}

const WAITS: ReadonlySet<ConnStatus> = new Set<ConnStatus>(['loading', 'connecting']);
// Asking again would only be answered the same until the page is loaded again.
const NEVER_AGAIN: ReadonlySet<ConnStatus> = new Set<ConnStatus>(['identity_failed', 'stale']);

export interface MachineChannelsDeps {
  workspace: Pick<Workspaces, 'snapshot' | 'subscribe' | 'signal'> & {
    machineConnection: (
      machineId: string,
      terminal: TerminalItem,
      revive: () => boolean,
    ) => Promise<MachineConnection | null>;
  };
  inventory: Pick<InventoryStore, 'subscribe' | 'getSnapshot'>;
}

export class MachineChannels {
  private readonly lines = new Map<string, Line>();
  // The panes whose own terminal has ended: their connection can say nothing more.
  private readonly spent = new WeakSet<object>();
  // The machines not gone back to, for as long as the page lives: a line is gone with its last
  // asker, and a machine that goes away and comes back is asked for anew.
  private readonly never = new Set<string>();
  private readonly paneOffs = new Map<ResourceConnection, () => void>();
  private readonly offs: (() => void)[] = [];
  private readonly startAt = Date.now() + START_MS;
  private hiddenAt: number | null = null;
  private asleep: boolean;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  private settling = false;
  private again = false;
  private over = false;

  constructor(private readonly d: MachineChannelsDeps) {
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
        ended: new Map(),
        carrier: null,
        state: 'waiting',
        making: false,
        retryAt: 0,
        retryMs: RETRY_MS,
        last: null,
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
    // Its own is asked nothing until it is seen to go direct.
    if (c === null || (c.terminal !== null && c.openAt === null)) return;
    c.host.ask(kind, (m) => {
      if (line.carrier !== c) return;
      if (m.s === 'ended') {
        this.endedAt(line, c);
        return;
      }
      line.said.set(kind, m);
      for (const a of [...(line.askers.get(kind) ?? [])]) a.said(m);
    });
  }

  // The terminal it was made through has ended, so another has to carry it.
  private endedAt(line: Line, c: Carrier): void {
    if (c.terminal === null) this.spent.add(c.host);
    else line.ended.set(c.terminal, Date.now());
    this.drop(line);
    this.settle();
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
    if (c.terminal !== null) c.conn.close(why);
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
    try {
      do {
        this.again = false;
        this.watchPanes();
        for (const line of [...this.lines.values()]) this.settleLine(line);
      } while (this.again && !this.over);
    } finally {
      this.settling = false;
    }
    this.wake();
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

  private settleLine(line: Line): void {
    if (line.askers.size === 0) {
      this.drop(line);
      if (!line.making) this.lines.delete(line.machineId);
      return;
    }
    if (this.asleep) {
      this.drop(line);
      this.is(line, 'waiting');
      return;
    }
    const panes = this.panesOf(line);
    const open = panes.filter((t) => t.conn.snapshot.status === 'open');
    const mine =
      line.carrier?.terminal === null ? open.find((t) => t.host === line.carrier?.host) : undefined;
    const pane = mine ?? open[0];
    if (pane !== undefined) {
      if (mine === undefined) this.take(line, { host: pane.host, conn: pane.conn, terminal: null });
      line.retryAt = 0;
      line.retryMs = RETRY_MS;
      line.last = null;
      this.is(line, 'open');
      return;
    }
    if (line.carrier !== null && line.carrier.terminal === null) this.drop(line);
    if (line.carrier !== null) this.settleOwn(line, line.carrier, panes.length > 0);
    else this.is(line, this.make(line, panes.length > 0));
  }

  // The user's own terminals of that machine, open here or on their way to it: a guest's pane and an
  // app's may ask a machine nothing.
  private panesOf(line: Line) {
    return this.d.workspace.snapshot.tabs.flatMap((t) => {
      if (t.idle !== null || t.guest !== undefined) return [];
      if (t.machineId !== line.machineId || t.ref.kind !== 'terminal') return [];
      const { status } = t.conn.snapshot;
      if (status !== 'open') this.spent.delete(t.host);
      return (status === 'open' || WAITS.has(status)) && !this.spent.has(t.host) ? [t] : [];
    });
  }

  private settleOwn(line: Line, c: Carrier, paneComing: boolean): void {
    const { status, path, noPath } = c.conn.snapshot;
    // It is given no relay to use. Were it to have one all the same, it is let go of.
    const relayed = path === 'relay';
    if (status === 'open' && !relayed) {
      if (c.openAt === null) {
        c.openAt = Date.now();
        for (const kind of line.askers.keys()) this.listen(line, kind);
      }
      line.last = null;
      this.is(line, 'open');
      return;
    }
    if (WAITS.has(status)) {
      this.is(line, (paneComing ? null : line.last) ?? 'waiting');
      return;
    }
    if (c.openAt !== null && Date.now() - c.openAt >= GOOD_MS) line.retryMs = RETRY_MS;
    if (NEVER_AGAIN.has(status)) this.never.add(line.machineId);
    line.retryAt = Date.now() + line.retryMs;
    line.retryMs = Math.min(line.retryMs * 2, RETRY_MAX_MS);
    line.last = relayed || noPath === true ? 'pane' : 'failed';
    this.drop(line);
    this.is(line, line.last);
  }

  private make(line: Line, paneComing: boolean): ChannelState {
    const machine = this.d.inventory.getSnapshot().active.find((m) => m.machine_id === line.machineId);
    if (machine?.online !== true) {
      // Back again, it is asked at once: what failed was the machine that went away.
      line.retryAt = 0;
      line.retryMs = RETRY_MS;
      line.last = null;
      return 'waiting';
    }
    if (paneComing) return 'waiting';
    if (this.never.has(line.machineId)) return 'failed';
    if (line.making || Date.now() < this.startAt || Date.now() < line.retryAt) return line.last ?? 'waiting';
    const terminal = this.terminalOf(line);
    if (terminal === undefined) return 'waiting';
    const used = [...this.lines.values()].filter((l) => l.making || (l.carrier?.terminal ?? null) !== null);
    if (used.length >= MOST) return 'limit';
    line.making = true;
    this.d.workspace
      .machineConnection(line.machineId, terminal, () => !this.asleep && !this.over)
      .catch(() => null)
      .then((made) => {
        line.making = false;
        if (made === null) {
          line.last = 'failed';
          line.retryAt = Date.now() + line.retryMs;
        } else if (this.over || this.asleep || line.askers.size === 0 || line.carrier !== null) {
          made.conn.close();
        } else {
          this.take(line, { host: made.host, conn: made.conn, terminal: terminal.ref.id });
          void made.conn.start(document.body);
        }
        this.settle();
      });
    return line.last ?? 'waiting';
  }

  private terminalOf(line: Line): TerminalItem | undefined {
    for (const [id, at] of line.ended) if (Date.now() - at >= ENDED_MS) line.ended.delete(id);
    return this.d.inventory
      .getSnapshot()
      .terminals.find(
        ({ machine, item }) =>
          machine.machine_id === line.machineId && item.state === 'running' && !line.ended.has(item.ref.id),
      )?.item;
  }

  // For what only time changes: the start, and each machine's next try.
  private wake(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.over || this.asleep) return;
    const now = Date.now();
    const at = [...this.lines.values()]
      .filter((l) => l.askers.size > 0 && l.carrier === null && !l.making)
      .map((l) => Math.max(l.retryAt, this.startAt))
      .filter((t) => t > now);
    if (at.length > 0) this.timer = setTimeout(() => this.settle(), Math.min(...at) - now);
  }
}
