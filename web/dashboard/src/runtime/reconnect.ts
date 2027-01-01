// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

export const MACHINE_OFFLINE = 'Its machine is offline: it connects once the machine is back.';

// Enforced here: the dashboard is the only party that decides to connect. Counted per pane's
// resource, named by its machine and its id together (resourceKey): an engine reports its own
// ids, so the id alone could be another machine's too, and that one would spend this one's.
export const RECONNECT_LIMIT = 3;
export const RECONNECT_WINDOW_MS = 5 * 60 * 1000;

export class ReconnectLimiter {
  private readonly attempts = new Map<string, number[]>();
  private readonly now: () => number;
  private readonly watchers = new Set<(key: string) => void>();

  constructor(
    now: () => number = Date.now,
    private readonly limit = RECONNECT_LIMIT,
  ) {
    this.now = now;
  }

  private recent(key: string): number[] {
    const t = this.now();
    const list = (this.attempts.get(key) ?? []).filter((x) => t - x < RECONNECT_WINDOW_MS);
    this.attempts.set(key, list);
    return list;
  }

  onChange(fn: (key: string) => void): () => void {
    this.watchers.add(fn);
    return () => this.watchers.delete(fn);
  }

  private changed(key: string): void {
    for (const fn of [...this.watchers]) fn(key);
  }

  take(key: string): boolean {
    const list = this.recent(key);
    if (list.length >= this.limit) return false;
    list.push(this.now());
    this.changed(key);
    return true;
  }

  // One the CP refused before issuing a permit (rate_limited, unavailable) was not spent.
  refund(key: string): void {
    this.recent(key).pop();
    this.changed(key);
  }

  // How long until one more may be taken; 0 when one may be taken now.
  freeIn(key: string): number {
    const list = this.recent(key);
    if (list.length < this.limit) return 0;
    return Math.max(0, (list[0] ?? 0) + RECONNECT_WINDOW_MS - this.now());
  }

  left(key: string): number {
    return this.limit - this.recent(key).length;
  }
}

export const resourceKey = (machineId: string, resourceId: string): string => `${machineId}/${resourceId}`;
