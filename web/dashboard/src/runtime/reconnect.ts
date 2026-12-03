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
 * The reconnect cap (ADR-0002 N-30, ADR-0003 §5): at most 3 reconnects per
 * resource per 5 minutes, enforced here, in the dashboard, which is the only
 * party that decides to connect. The first connection is not a reconnect.
 */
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

  /** Told of every reconnect taken or given back, by resource: two tabs of
   * one resource share its reconnects, and each shows what is left. */
  onChange(fn: (resourceId: string) => void): () => void {
    this.watchers.add(fn);
    return () => this.watchers.delete(fn);
  }

  private changed(resourceId: string): void {
    for (const fn of [...this.watchers]) fn(resourceId);
  }

  /** Takes one reconnect for the resource, or says no. */
  take(resourceId: string): boolean {
    const list = this.recent(resourceId);
    if (list.length >= RECONNECT_LIMIT) return false;
    list.push(this.now());
    this.changed(resourceId);
    return true;
  }

  /** Gives back the last reconnect taken: one the CP refused before it
   * issued a permit (rate_limited, unavailable) was not spent. */
  refund(resourceId: string): void {
    this.recent(resourceId).pop();
    this.changed(resourceId);
  }

  left(resourceId: string): number {
    return RECONNECT_LIMIT - this.recent(resourceId).length;
  }
}
