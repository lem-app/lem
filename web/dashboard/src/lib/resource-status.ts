// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

/**
 * A terminal's or an app's status: the one rule every view uses (cards, the
 * workspace rail, search, the resource dialog; docs/design/dashboard-workspace.md
 * §2 "Resource card"). It depends on the machine as well as the item: the
 * control plane answers an offline machine's last reported list, so what an
 * item says is current only while its machine is active and online.
 * Otherwise its status is "machine offline" (grey, still), and what it last
 * reported is the secondary text: "was running · last seen 2 d ago".
 *
 * The words are lower case in the text, capitalised by style where shown
 * first.
 */

import type { AppItem, InventoryItem, MachineSummary, TerminalItem } from '@/api/types';
import type { Tone } from '@/components/brand';
import { since } from '@/lib/utils';

/** What of a machine the rule reads. */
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
  /** The state: "running", "reachable", "machine offline", … */
  text: string;
  pulse: boolean;
  /** Only when its machine is not up: what the item last reported, and when
   * the machine was last seen ("was running · last seen 2 d ago"). */
  detail?: string;
}

/** The machine can take a new open: active and online. */
export function machineUp(m: Pick<MachineSummary, 'status' | 'online'>): boolean {
  return m.status === 'active' && m.online;
}

/** The item's own state, as it last reported it. */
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

/** The status line's dot and words, and, for a machine not up, what it last reported. */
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

/** Entries on a machine that is up first, the others after; otherwise in
 * the order given. */
export function upFirst<T extends { machine: Pick<MachineSummary, 'status' | 'online'> }>(
  entries: readonly T[],
): T[] {
  return [...entries].sort((a, b) => Number(!machineUp(a.machine)) - Number(!machineUp(b.machine)));
}

/** Terminal states that are over and folded away. A failed one is over too,
 * but stays in sight. */
const ENDED: ReadonlySet<TerminalItem['state']> = new Set(['stopped', 'exited', 'lost']);

/** The item has stopped, by its own state: a terminal that stopped, exited
 * or was lost, or an app not connected. Lists fold these under "Stopped"
 * (components/Collapsible.tsx). A failed terminal is not folded (a failure
 * stays in sight), a terminal starting or stopping has not stopped yet, and
 * an item on an offline machine is judged by what it last reported. */
export function stopped(item: InventoryItem): boolean {
  return 'state' in item ? ENDED.has(item.state) : !item.published;
}

/** The entries not stopped, and the stopped ones, each in the order given. */
export function splitStopped<T extends { item: InventoryItem }>(
  entries: readonly T[],
): { live: T[]; stopped: T[] } {
  const live: T[] = [];
  const done: T[] = [];
  for (const e of entries) (stopped(e.item) ? done : live).push(e);
  return { live, stopped: done };
}
