// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The control plane answers an offline machine's last reported list, so an item's own state is
// current only while its machine is up.

import type { Tone } from '@lem/design-system/react/brand';
import type { AppItem, InventoryItem, MachineSummary, TerminalItem } from '@/api/types';
import { since } from '@/lib/utils';

export type MachineState = Pick<MachineSummary, 'status' | 'online' | 'last_seen'>;

export const TERMINAL_TONE: Record<TerminalItem['state'], Tone> = {
  starting: 'amber',
  running: 'green',
  stopping: 'amber',
  stopped: 'grey',
  exited: 'grey',
  lost: 'red',
  failed: 'red',
};

export const REACHABILITY: Record<AppItem['reachability'], string> = {
  reachable: 'reachable',
  unreachable: 'not reachable',
  foreign_listener: 'served by another user',
};

export interface ResourceStatus {
  tone: Tone;
  text: string;
  pulse: boolean;
  detail?: string;
}

export function machineUp(m: Pick<MachineSummary, 'status' | 'online'>): boolean {
  return m.status === 'active' && m.online;
}

function reported(item: InventoryItem): ResourceStatus {
  if ('state' in item)
    return {
      tone: TERMINAL_TONE[item.state],
      text: item.state,
      pulse: item.state === 'starting' || item.state === 'stopping',
    };
  if (!item.published) return { tone: 'grey', text: 'not connected', pulse: false };
  return {
    tone: item.reachability === 'reachable' ? 'green' : 'amber',
    text: REACHABILITY[item.reachability],
    pulse: false,
  };
}

export function resourceStatus(machine: MachineState, item: InventoryItem, now?: number): ResourceStatus {
  const own = reported(item);
  if (machineUp(machine)) return own;
  const was = 'state' in item && (item.state === 'exited' || item.state === 'failed') ? 'had' : 'was';
  const seen = machine.last_seen !== undefined ? ` · last seen ${since(machine.last_seen, now)}` : '';
  return {
    tone: 'grey',
    text: machine.status === 'revoked' ? 'machine removed' : 'machine offline',
    pulse: false,
    detail: `${was} ${own.text}${seen}`,
  };
}

export function upFirst<T extends { machine: Pick<MachineSummary, 'status' | 'online'> }>(
  entries: readonly T[],
): T[] {
  return [...entries].sort((a, b) => Number(!machineUp(a.machine)) - Number(!machineUp(b.machine)));
}

const ENDED: ReadonlySet<TerminalItem['state']> = new Set(['stopped', 'exited', 'lost']);

export function stopped(item: InventoryItem): boolean {
  return 'state' in item ? ENDED.has(item.state) : !item.published;
}

export function splitStopped<T extends { item: InventoryItem }>(
  entries: readonly T[],
): { live: T[]; stopped: T[] } {
  const live: T[] = [];
  const done: T[] = [];
  for (const e of entries) (stopped(e.item) ? done : live).push(e);
  return { live, stopped: done };
}
