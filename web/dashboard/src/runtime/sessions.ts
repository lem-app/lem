// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The live agent sessions of the user's own machines, as the dashboard shows them. Titles and
// folders are what an agent on a machine chose to call things: untrusted text, shown as text only,
// kept in memory only, and never part of a request, an address, a stored layout or a log.

import { createContext, useContext, useSyncExternalStore } from 'react';
import type { MachineSummary, TerminalItem } from '@/api/types';
import { openInWorkspace } from '@/lib/open-resource';
import type { Workspaces } from './workspace';

// blocked: it needs the user. What it asks is not known here: the pane alone shows that.
export type SessionState = 'blocked' | 'working' | 'idle';

export interface AgentSession {
  // Unlike any other session's, and the same for as long as this one is listed.
  readonly key: string;
  // Both are the dashboard's own records, never the machine's words about itself.
  readonly machine: MachineSummary;
  readonly terminal: TerminalItem;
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
  // What it has now. An empty list is the only thing that says it has none.
  | { readonly state: 'listed'; readonly sessions: readonly AgentSession[]; readonly more: boolean }
  // On its way, or being asked again after a lost connection.
  | { readonly state: 'asking' }
  | { readonly state: 'offline' }
  // Its engine is older than the list; needs is the first version with it.
  | { readonly state: 'old'; readonly needs: string }
  // Online, and there is no list to show. refused: it gives none. failed: no connection to it.
  // limit: not asked, since the dashboard is connected to as many machines as it may be.
  | { readonly state: 'unavailable'; readonly why: 'refused' | 'failed' | 'limit' };

export interface SessionsSnapshot {
  // Of every machine together: those that need the user, the one waiting longest first; then
  // working and then idle, the one that changed last first.
  readonly sessions: readonly AgentSession[];
  readonly needYou: number;
  // Each machine of the user's own, in the inventory's order.
  readonly machines: readonly { readonly machine: MachineSummary; readonly is: MachineSessions }[];
  // No machine is still being asked.
  readonly settled: boolean;
}

export interface SessionsSource {
  // The machines are asked only while there is a listener.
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

// Shows the session's terminal: the pane it is open in, else a new one. It rejects as
// openInWorkspace does, for the page to say.
export function openSession(workspace: Pick<Workspaces, 'open'>, s: AgentSession): Promise<void> {
  return openInWorkspace(workspace, s.machine, s.terminal);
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
