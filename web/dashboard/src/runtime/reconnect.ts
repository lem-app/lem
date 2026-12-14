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

// Enforced here: the dashboard is the only party that decides to connect.
export const RECONNECT_LIMIT = 3;
export const RECONNECT_WINDOW_MS = 5 * 60 * 1000;

export class ReconnectLimiter {
  private readonly attempts = new Map<string, number[]>();
  private readonly now: () => number;
  private readonly watchers = new Set<(resourceId: string) => void>();

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  private recent(resourceId: string): number[] {
    const t = this.now();
    const list = (this.attempts.get(resourceId) ?? []).filter((x) => t - x < RECONNECT_WINDOW_MS);
    this.attempts.set(resourceId, list);
    return list;
  }

  onChange(fn: (resourceId: string) => void): () => void {
    this.watchers.add(fn);
    return () => this.watchers.delete(fn);
  }

  private changed(resourceId: string): void {
    for (const fn of [...this.watchers]) fn(resourceId);
  }

  take(resourceId: string): boolean {
    const list = this.recent(resourceId);
    if (list.length >= RECONNECT_LIMIT) return false;
    list.push(this.now());
    this.changed(resourceId);
    return true;
  }

  // One the CP refused before issuing a permit (rate_limited, unavailable) was not spent.
  refund(resourceId: string): void {
    this.recent(resourceId).pop();
    this.changed(resourceId);
  }

  left(resourceId: string): number {
    return RECONNECT_LIMIT - this.recent(resourceId).length;
  }
}
