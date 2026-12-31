// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// For tests only: sessions without machines or connections to them. Give it to
// SessionsContext.Provider.

import type { AgentId, MachineSummary, TerminalItem } from '@/api/types';
import { sessionsSnapshot, type AgentSession, type MachineSessions, type SessionsSource } from './sessions';

export function aMachine(alias: string, over: Partial<MachineSummary> = {}): MachineSummary {
  return {
    machine_id: `m_${alias}`,
    alias,
    status: 'active',
    online: true,
    key_version: 1,
    engine_version: 'v0.3.2',
    ...over,
  };
}

export function aTerminal(name: string, over: Partial<TerminalItem> = {}): TerminalItem {
  return {
    ref: { kind: 'terminal', id: `trm_${name}` },
    label: name,
    created_at: 1,
    updated_at: 1,
    state: 'running',
    attached: 0,
    ...over,
  };
}

// name is the terminal's, which has one session at a time unless session names it.
export function aSession(
  machine: MachineSummary,
  name: string,
  over: Partial<Omit<AgentSession, 'key' | 'machine'>> = {},
): AgentSession {
  const terminal = over.terminal ?? aTerminal(name);
  return {
    title: 'Fix the login redirect',
    folder: '/home/u/shop',
    state: 'working',
    since: Date.now() - 60_000,
    ...over,
    key: `${machine.machine_id}/${over.session ?? terminal.ref.id}`,
    machine,
    terminal,
    terminals: over.terminals ?? [terminal],
  };
}

export const listed = (...sessions: AgentSession[]): MachineSessions => ({
  state: 'listed',
  sessions,
  more: false,
});

type Machine = [MachineSummary, MachineSessions, AgentId[]?];

const snapshotOf = (machines: Machine[]) =>
  sessionsSnapshot(machines.map(([machine, is, agents]) => ({ machine, is, agents })));

export class FakeSessions implements SessionsSource {
  private snap;
  private readonly listeners = new Set<() => void>();

  constructor(machines: Machine[] = []) {
    this.snap = snapshotOf(machines);
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = () => this.snap;

  set(machines: Machine[]): void {
    this.snap = snapshotOf(machines);
    for (const fn of [...this.listeners]) fn();
  }
}
