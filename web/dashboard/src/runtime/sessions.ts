// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The live agent sessions of the user's own machines, as the dashboard shows them. Titles and
// folders are what an agent on a machine chose to call things: untrusted text, shown as text only,
// kept in memory only, and never part of a request, an address, a stored layout or a log.

import { createContext, useContext, useSyncExternalStore } from 'react';
import type { AgentBar, AgentId, InventoryItem, MachineSummary, SessionRow, TerminalItem } from '@/api/types';
import { ENGINE_FEATURES, newerEngineNeeded } from '@/lib/engine-features';
import type { InventorySnapshot, InventoryStore } from '@/lib/inventory';
import { openInWorkspace } from '@/lib/open-resource';
import type { FrameHost } from './frame-host';
import type { ChannelState, MachineChannels } from './machine-channel';
import { chromeTitle } from './terminal-signals';
import type { Workspaces } from './workspace';

// blocked: it needs the user. What it asks is not known here: the pane alone shows that.
export type SessionState = 'blocked' | 'working' | 'idle';

export interface AgentSession {
  // Unlike any other session's, and the same for as long as this one is listed.
  readonly key: string;
  // Both are the dashboard's own records, never the machine's words about itself.
  readonly machine: MachineSummary;
  readonly terminal: TerminalItem;
  // Every one that shows it: a multiplexer's sessions share its terminals.
  readonly terminals: readonly TerminalItem[];
  // The machine's own name for it, where it has one: opaque, and told to that machine's frames alone.
  readonly session?: string;
  // One line, never empty: the session's title, else its folder's name, else its terminal's label.
  readonly title: string;
  // The folder it began in, or '' where that is not known. One longer than 512 bytes is its end,
  // after an ellipsis.
  readonly folder: string;
  readonly state: SessionState;
  // When it came into that state, in ms since 1970: the machine's clock, but never later than now.
  readonly since: number;
}

export type MachineSessions =
  // What it has, or while it is asked again what it last said. An empty list is the only thing that
  // says it has none. why: it is not being asked now, as under unavailable.
  | {
      readonly state: 'listed';
      readonly sessions: readonly AgentSession[];
      readonly more: boolean;
      readonly why?: 'failed' | 'limit';
    }
  // On its way. One that could not be reached keeps saying so while it is tried again.
  | { readonly state: 'asking' }
  | { readonly state: 'offline' }
  // Its engine is too old to list while no terminal of it is open; needs is the first that is not.
  | { readonly state: 'old'; readonly needs: string }
  // Online, and there is no list to show. refused: it gives none. failed: no connection to it.
  // locked: it wants the passkey first. limit: not asked, since the dashboard is connected to as many
  // machines as it may be.
  | { readonly state: 'unavailable'; readonly why: 'refused' | 'failed' | 'locked' | 'limit' };

export interface SessionsSnapshot {
  // Of every machine together: those that need the user, the one waiting longest first; then
  // working and then idle, the one that changed last first.
  readonly sessions: readonly AgentSession[];
  readonly needYou: number;
  // Each machine of the user's own, in the inventory's order.
  readonly machines: readonly {
    readonly machine: MachineSummary;
    readonly is: MachineSessions;
    // Those set up there as it last said, also while there is no list; without it, it has not yet.
    readonly agents?: readonly AgentId[] | undefined;
  }[];
  // No machine is still being asked.
  readonly settled: boolean;
}

export interface SessionsSource {
  subscribe: (fn: () => void) => () => void;
  // The same object until something changes.
  getSnapshot: () => SessionsSnapshot;
}

// Null while the Agent view is off. The shell provides it.
export const SessionsContext = createContext<SessionsSource | null>(null);

const never = () => () => undefined;
const none = () => null;

// Null while the Agent view is off: then nothing of sessions is shown, and no machine is asked.
export function useSessions(): SessionsSnapshot | null {
  const source = useContext(SessionsContext);
  return useSyncExternalStore<SessionsSnapshot | null>(
    source?.subscribe ?? never,
    source?.getSnapshot ?? none,
  );
}

// How long an opened pane's frame has to say that it shows an agent.
export const AGENT_WAIT_MS = 20_000;

// Shows the session in the Agent view of a terminal it runs in: in a pane it is open in, else in a new
// one. It rejects as openInWorkspace does, for the page to say.
export async function openSession(
  workspace: Pick<Workspaces, 'open' | 'snapshot'>,
  s: AgentSession,
): Promise<void> {
  const terminal = placeOf(workspace, s);
  await openInWorkspace(workspace, s.machine, terminal);
  const host = hostOf(workspace, s.machine, terminal);
  if (!host) return;
  if (s.session === undefined) turnToAgent(host);
  else host.openSession(s.session);
}

// The terminal that shows it already, else one that is open, else the first.
function placeOf(workspace: Pick<Workspaces, 'snapshot'>, s: AgentSession): TerminalItem {
  const open = s.terminals.filter((t) => hostOf(workspace, s.machine, t) !== undefined);
  const shows = open.find((t) => shownIn(hostOf(workspace, s.machine, t)?.agent() ?? null, s));
  return shows ?? open[0] ?? s.terminal;
}

export function shownIn(bar: AgentBar | null, s: AgentSession): boolean {
  return s.session === undefined || bar?.session === s.session;
}

function hostOf(
  workspace: Pick<Workspaces, 'snapshot'>,
  machine: MachineSummary,
  terminal: InventoryItem,
): FrameHost | null | undefined {
  return workspace.snapshot.tabs.find(
    (t) => t.guest === undefined && t.machineId === machine.machine_id && t.ref.id === terminal.ref.id,
  )?.host;
}

// Tells the agents of a machine once it has said which, and null before that when it does not in time.
function agentsSaid(
  source: SessionsSource,
  machineId: string,
  tell: (agents: readonly AgentId[] | null) => void,
): void {
  const look = () => {
    const m = source.getSnapshot().machines.find((x) => x.machine.machine_id === machineId);
    if (m?.agents === undefined) return;
    off();
    clearTimeout(timer);
    tell(m.agents);
  };
  const off = source.subscribe(look);
  const timer = setTimeout(() => tell(null), AGENT_WAIT_MS);
  look();
}

// Which agent to start, by what a machine that is yet to say its agents then says.
export interface AgentToCome {
  source: SessionsSource;
  of: (agents: readonly AgentId[] | null) => AgentId;
}

// Opens the terminal just made for a new session and has its frame start the agent there. Where the
// machine is yet to say which it has, the frame knows of the session meanwhile, so that whatever is
// typed there, or a frame loaded again, still keeps the agent's line from being typed.
export async function startSession(
  workspace: Pick<Workspaces, 'open' | 'snapshot'>,
  machine: MachineSummary,
  terminal: InventoryItem,
  agent: AgentId | AgentToCome,
  how: 'start' | 'resume',
  text: string,
): Promise<void> {
  await openInWorkspace(workspace, machine, terminal);
  const host = hostOf(workspace, machine, terminal);
  if (typeof agent === 'string') {
    host?.startAgent(agent, how, text);
    return;
  }
  if (!host) return;
  host.startAgent(null, how, text);
  agentsSaid(agent.source, machine.machine_id, (agents) => host.nameAgent(agent.of(agents)));
}

// Once, on the first word of an agent: from then on the layout is the user's to choose.
function turnToAgent(host: Pick<FrameHost, 'agent' | 'onAgent' | 'agentLayout'>): void {
  const turn = (): boolean => {
    const bar = host.agent();
    if (bar?.layout === 'terminal') host.agentLayout('agent');
    return bar !== null;
  };
  if (turn()) return;
  const off = host.onAgent(() => {
    if (turn()) stop();
  });
  const timer = setTimeout(() => stop(), AGENT_WAIT_MS);
  const stop = () => {
    clearTimeout(timer);
    off();
  };
}

const RANK: Record<SessionState, number> = { blocked: 0, working: 1, idle: 2 };

function order(a: AgentSession, b: AgentSession): number {
  if (a.state !== b.state) return RANK[a.state] - RANK[b.state];
  const later = b.since - a.since;
  return (a.state === 'blocked' ? -later : later) || (a.key < b.key ? -1 : 1);
}

export function sessionsSnapshot(machines: SessionsSnapshot['machines']): SessionsSnapshot {
  const sessions = machines.flatMap(({ is }) => (is.state === 'listed' ? is.sessions : [])).sort(order);
  return {
    sessions,
    needYou: sessions.filter((s) => s.state === 'blocked').length,
    machines,
    settled: machines.every(({ is }) => is.state !== 'asking'),
  };
}

// A machine that gave no list is not asked again for this long, unless its engine changes: it says
// the same however often it is asked.
export const REFUSED_MS = 10 * 60_000;

interface Asked {
  stop: () => void;
  channel: ChannelState;
  rows: readonly SessionRow[] | null;
  more: boolean;
}

const EMPTY = sessionsSnapshot([]);

// What an engine that names no agents is taken to have.
const UNNAMED: readonly AgentId[] = ['claude-code'];

// It may not be the machine that said it, or this browser may not read it now.
const FORGETS: ReadonlySet<ChannelState> = new Set<ChannelState>(['stopped', 'locked']);

// Asks each machine for as long as the store is open, which is as long as the dashboard is: what
// needs the user is worth knowing on every page of it.
export class SessionsStore implements SessionsSource {
  private snap = EMPTY;
  private readonly listeners = new Set<() => void>();
  private readonly asked = new Map<string, Asked>();
  private readonly agents = new Map<string, readonly AgentId[]>();
  // Each with the timer that ends it.
  private readonly refused = new Map<
    string,
    { version: string | undefined; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly offInventory: () => void;
  private closed = false;

  constructor(
    private readonly channels: Pick<MachineChannels, 'ask'>,
    private readonly inventory: Pick<InventoryStore, 'subscribe' | 'getSnapshot'>,
  ) {
    this.offInventory = inventory.subscribe(() => this.update());
    this.update();
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): SessionsSnapshot => this.snap;

  close(): void {
    this.closed = true;
    this.offInventory();
    for (const r of this.refused.values()) clearTimeout(r.timer);
    for (const id of [...this.asked.keys()]) this.drop(id);
    this.snap = EMPTY;
    for (const fn of [...this.listeners]) fn();
  }

  private online(id: string): boolean {
    return this.inventory.getSnapshot().active.some((m) => m.machine_id === id && m.online);
  }

  private drop(machineId: string): void {
    const a = this.asked.get(machineId);
    this.asked.delete(machineId);
    a?.stop();
  }

  private isRefused(m: MachineSummary): boolean {
    const r = this.refused.get(m.machine_id);
    if (r === undefined) return false;
    if (r.version === m.engine_version) return true;
    clearTimeout(r.timer);
    this.refused.delete(m.machine_id);
    return false;
  }

  private ask(m: MachineSummary): void {
    const id = m.machine_id;
    if (this.asked.has(id)) return;
    const a: Asked = { stop: () => undefined, channel: 'waiting', rows: null, more: false };
    this.asked.set(id, a);
    const mine = () => this.asked.get(id) === a;
    a.stop = this.channels.ask(id, 'sessions', {
      is: (state) => {
        a.channel = state;
        if (FORGETS.has(state) || state === 'old' || (state !== 'open' && !this.online(id))) a.rows = null;
        if (FORGETS.has(state)) this.agents.delete(id);
        if (mine()) this.publish();
      },
      said: (v) => {
        if (!mine()) return;
        if (v.s === 'list') {
          a.rows = v.sessions;
          a.more = v.more;
          this.agents.set(id, v.agents ?? UNNAMED);
          this.publish();
          return;
        }
        if (v.s === 'cannot') this.refuse(id);
      },
    });
    if (!mine()) a.stop();
  }

  private refuse(id: string): void {
    const m = this.inventory.getSnapshot().active.find((x) => x.machine_id === id);
    clearTimeout(this.refused.get(id)?.timer);
    const timer = setTimeout(() => {
      this.refused.delete(id);
      this.update();
    }, REFUSED_MS);
    this.refused.set(id, { version: m?.engine_version, timer });
    this.agents.set(id, UNNAMED);
    this.drop(id);
    this.publish();
  }

  // Whom to ask, by the inventory alone.
  private update(): void {
    const inv = this.inventory.getSnapshot();
    const wanted = new Set<string>();
    for (const m of inv.active) {
      if (newerEngineNeeded('sessions', m.engine_version) !== null || this.isRefused(m)) continue;
      // One the control plane has lost sight of may still be connected to this page.
      if (!m.online && this.asked.get(m.machine_id)?.channel !== 'open') continue;
      if (inv.terminals.some((t) => t.machine === m && t.item.state === 'running')) wanted.add(m.machine_id);
    }
    for (const id of [...this.asked.keys()]) if (!wanted.has(id)) this.drop(id);
    for (const m of inv.active) if (wanted.has(m.machine_id)) this.ask(m);
    this.publish();
  }

  private publish(): void {
    if (this.closed) return;
    const inv = this.inventory.getSnapshot();
    this.snap = sessionsSnapshot(
      inv.active.map((machine) => ({
        machine,
        is: this.stateOf(machine, inv),
        agents: this.agents.get(machine.machine_id),
      })),
    );
    for (const fn of [...this.listeners]) fn();
  }

  private stateOf(m: MachineSummary, inv: InventorySnapshot): MachineSessions {
    const a = this.asked.get(m.machine_id);
    if (a !== undefined && a.rows !== null)
      return {
        state: 'listed',
        sessions: rowsOf(m, a.rows, inv),
        more: a.more,
        ...(a.channel === 'failed' || a.channel === 'limit' ? { why: a.channel } : {}),
      };
    if (!m.online) return { state: 'offline' };
    if (a?.channel === 'old' || newerEngineNeeded('sessions', m.engine_version) !== null)
      return { state: 'old', needs: ENGINE_FEATURES.sessionsPermit };
    if (this.refused.has(m.machine_id)) return { state: 'unavailable', why: 'refused' };
    if (a !== undefined) {
      if (a.channel === 'stopped') return { state: 'unavailable', why: 'failed' };
      return a.channel === 'failed' || a.channel === 'locked' || a.channel === 'limit'
        ? { state: 'unavailable', why: a.channel }
        : { state: 'asking' };
    }
    const read = inv.resources[m.machine_id];
    if (read === undefined || read.state === 'loading') return { state: 'asking' };
    if (read.state === 'error') return { state: 'unavailable', why: 'failed' };
    // No terminal runs there, so nothing runs in one.
    return { state: 'listed', sessions: [], more: false };
  }
}

// Which machine a row is of is never read from the row: it is the one that was asked. One of a
// terminal the dashboard does not know of is left out until it next reads the machine's list, for
// its own reasons: nothing a session says makes it ask the control plane.
function rowsOf(
  machine: MachineSummary,
  rows: readonly SessionRow[],
  inv: InventorySnapshot,
): AgentSession[] {
  const terminals = new Map(
    inv.terminals.flatMap((t) => (t.machine === machine ? [[t.item.ref.id, t.item]] : [])),
  );
  return rows.flatMap((r) => {
    const shown = (r.terminals ?? [r.terminal]).flatMap((id) => terminals.get(id) ?? []);
    const terminal = shown[0];
    if (terminal === undefined) return [];
    return [
      {
        key: `${machine.machine_id}/${r.session ?? r.terminal}`,
        machine,
        terminal,
        terminals: shown,
        ...(r.session === undefined ? {} : { session: r.session }),
        title: r.title || chromeTitle(r.folder.split('/').findLast((p) => p !== '')) || terminal.label,
        folder: r.folder,
        state: r.state,
        since: Math.min(r.since, Date.now()),
      },
    ];
  });
}
