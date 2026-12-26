// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The permits the lists of sessions may ask for, counted for all this browser's pages together: first
// asks, the relay tried for want of a direct path, and reconnects.
//
// The control plane gives a user 30 in a minute and a terminal 12 in five, whoever asks, and refuses
// what comes after. A page's panes start no more than BUCKET + REFILLS_PER_MIN of the 30, and
// RESOURCE_STARTS with RECONNECT_LIMIT of the 12. The lists have no more than what is left, and of
// the 30 less: a resource in a tab of its own keeps no count with these pages.

import { readListPermits, writeListPermits } from './persist';

export const LIST_PER_MIN = 4;
export const LIST_MIN_MS = 60_000;
export const LIST_PER_TERMINAL = 2;
export const LIST_TERMINAL_MS = 5 * 60_000;

export interface ListPermit {
  readonly terminal: string;
  readonly at: number;
}

function freeAt(all: readonly ListPermit[], terminal: string): number {
  const of = all.filter((p) => p.terminal === terminal);
  return Math.max(
    (all[all.length - LIST_PER_MIN]?.at ?? -Infinity) + LIST_MIN_MS,
    (of[of.length - LIST_PER_TERMINAL]?.at ?? -Infinity) + LIST_TERMINAL_MS,
  );
}

export class ListPermits {
  constructor(
    private readonly storage: Storage | null,
    private readonly userId: string,
    private readonly signal: AbortSignal,
    private readonly locks: Pick<LockManager, 'request'> | undefined = navigator.locks,
  ) {}

  // Null where pages could not count together: none may be asked for.
  private read(now: number): ListPermit[] | null {
    if (this.locks === undefined) return null;
    const all = readListPermits(this.storage, this.userId);
    if (all === null) return null;
    // A clock set back makes none of them later than now.
    return all.map((p) => ({ ...p, at: Math.min(p.at, now) })).filter((p) => now - p.at < LIST_TERMINAL_MS);
  }

  // How many of a terminal's are taken, and when it may have another: what take will say, unless
  // another page is first.
  look(terminal: string, now: number): { used: number; freeAt: number } {
    const all = this.read(now);
    if (all === null) return { used: 0, freeAt: Infinity };
    return { used: all.filter((p) => p.terminal === terminal).length, freeAt: freeAt(all, terminal) };
  }

  async take(terminal: string): Promise<boolean> {
    if (this.locks === undefined) return false;
    return this.locks.request(`lem-list-permits ${this.userId}`, { mode: 'exclusive' }, async () => {
      const now = Date.now();
      const all = this.read(now);
      if (all === null || this.signal.aborted || freeAt(all, terminal) > now) return false;
      return writeListPermits(this.storage, this.userId, [...all, { terminal, at: now }]);
    });
  }
}
