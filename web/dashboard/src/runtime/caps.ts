// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Every live pane costs memory and a permit. Which panes give theirs up is decided here, from
// what this page itself has shown and when: nothing a frame says is an input.

export interface Caps {
  readonly soft: number;
  readonly hard: number;
}

// A workspace holds at most 8 panes, so the panes that are never suspended always fit a hard cap.
export const CAPS = { wide: { soft: 16, hard: 20 }, phone: { soft: 6, hard: 8 } } as const;
export const SPARED_MS = 10 * 60 * 1000;
export const IDLE_MS = 30 * 60 * 1000;

export type Why = 'cap' | 'idle';

export interface LivePane {
  readonly id: string;
  // On screen, or in the workspace that is shown: never suspended to make room for another.
  readonly kept: boolean;
  // When it was last kept, by the wall clock.
  readonly last: number;
  // A terminal, or an app someone else shares: suspended when left alone long enough.
  readonly idles: boolean;
}

// The live panes to suspend at `now`, each with the reason.
export function toSuspend(live: readonly LivePane[], now: number, caps: Caps): Map<string, Why> {
  const out = new Map<string, Why>();
  // Longest away first; equal times in the order given, so the choice never depends on a sort.
  const away = live.filter((p) => !p.kept).sort((a, b) => a.last - b.last);
  for (const p of away) if (p.idles && now - p.last >= IDLE_MS) out.set(p.id, 'idle');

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
