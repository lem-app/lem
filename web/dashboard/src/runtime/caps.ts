// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Every live pane costs memory, a permit and, when relayed, some of the few connections the
// relay lets one person hold. Which panes give theirs up is decided here, from what this page
// itself has shown and when: nothing a frame says is an input.

export interface Caps {
  readonly soft: number;
  readonly hard: number;
}

// A workspace holds at most 8 panes, so the panes that are never suspended always fit a hard cap.
export const CAPS = { wide: { soft: 16, hard: 20 }, phone: { soft: 6, hard: 8 } } as const;
export const SPARED_MS = 10 * 60 * 1000;
export const IDLE_MS = 30 * 60 * 1000;

// What the relay lets one person's connections hold at once (its user-quota), and what one
// relayed connection holds of it: one allocation at each end, as each end gathers on a single
// relay address.
export const RELAY_SLOTS = 16;
export const RELAY_SLOTS_EACH = 2;
export const RELAY_CAP = Math.floor(RELAY_SLOTS / RELAY_SLOTS_EACH);

export type Why = 'cap' | 'idle' | 'relay';

export interface LivePane {
  readonly id: string;
  // On screen, or in the workspace that is shown: never suspended to make room for another.
  readonly kept: boolean;
  // When it was last kept, by the wall clock.
  readonly last: number;
  // A terminal, or an app someone else shares: suspended when left alone long enough.
  readonly idles: boolean;
  readonly relayed: boolean;
}

// The live panes to suspend at `now`, each with the reason. `asking` is a pane about to take a
// place on the relay: when no other relayed pane can give its place up, it is the one refused.
export function toSuspend(
  live: readonly LivePane[],
  now: number,
  caps: Caps,
  asking?: string,
): Map<string, Why> {
  const out = new Map<string, Why>();
  // Longest away first; equal times in the order given, so the choice never depends on a sort.
  const away = live.filter((p) => !p.kept).sort((a, b) => a.last - b.last);
  for (const p of away) if (p.idles && now - p.last >= IDLE_MS) out.set(p.id, 'idle');

  let relayed = live.filter((p) => p.relayed && !out.has(p.id)).length;
  for (const p of away) {
    if (relayed <= RELAY_CAP) break;
    if (!p.relayed || out.has(p.id)) continue;
    out.set(p.id, 'relay');
    relayed--;
  }
  if (relayed > RELAY_CAP && asking !== undefined && !out.has(asking)) out.set(asking, 'relay');

  let n = live.length - out.size;
  for (const p of away) {
    if (n <= caps.soft) break;
    if (out.has(p.id)) continue;
    // Past the soft cap a pane used a moment ago stays, so going back and forth between a few
    // panes closes none of them; past the hard cap nothing away is spared.
    if (n <= caps.hard && now - p.last < SPARED_MS) continue;
    out.set(p.id, 'cap');
    n--;
  }
  return out;
}
