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

// Only the dashboard's own chrome sets the mode. A frame can only ask (copy_ask) or report support
// (copy_supported), and neither grants anything. Off also makes the frame's SYN decline copies.

export const COPY_KEY = 'lem.workspace.copy.v1.';

export const copyKey = (userId: string, machineId: string): string => `${COPY_KEY}${userId}.${machineId}`;

export type CopyMode = 'ask' | 'allow' | 'off';

const stored: Record<CopyMode, string> = { ask: 'asked', allow: 'allow', off: 'off' };

const RANK: Record<CopyMode, number> = { off: 0, ask: 1, allow: 2 };

const modeOf = (v: string | null | undefined): CopyMode =>
  v === 'allow' ? 'allow' : v === 'off' ? 'off' : 'ask';

export interface CopyAsker {
  readonly machineId: string;
}

export class ProgramCopy {
  private readonly store: Storage | null;
  private readonly userId: string;
  private readonly dismissed = new Set<string>();
  private readonly asks = new Set<CopyAsker>();
  private readonly listeners = new Set<(machineId: string | null) => void>();
  private readonly deciders = new Set<(machineId: string | null) => void>();
  private readonly setters = new Set<(machineId: string, mode: CopyMode) => void>();
  private readonly memo = new Map<string, CopyMode>();
  // Page memory only: nothing is kept that the user did not choose.
  private readonly seen = new Set<string>();
  private readonly onStorage: (e: StorageEvent) => void;
  // Must not outlast the frame's own offer window (term.js PROGRAM_COPY.offerFor).
  private readonly askFor: number | null;
  // Each expiring question's own mark, so an old timer ends only its own.
  private readonly askTokens = new Map<CopyAsker, object>();
  // The mode underneath is untouched, so switching back restores it.
  private readonly pausedHere = new Set<string>();

  constructor(store: Storage | null, userId: string, opts: { askFor?: number } = {}) {
    this.store = store;
    this.userId = userId;
    this.askFor = opts.askFor ?? null;
    this.onStorage = (e: StorageEvent) => {
      const prefix = copyKey(userId, '');
      if (e.key === null) this.decided(null);
      else if (!e.key.startsWith(prefix)) return;
      else if (modeOf(e.oldValue) !== modeOf(e.newValue)) this.decided(e.key.slice(prefix.length));
      else this.changed(e.key.slice(prefix.length));
    };
    if (typeof window !== 'undefined') window.addEventListener('storage', this.onStorage);
  }

  private raw(machineId: string): string | null | undefined {
    try {
      if (this.store !== null) return this.store.getItem(copyKey(this.userId, machineId));
    } catch {
      // Storage refused: this page's.
    }
    return undefined;
  }

  mode(machineId: string): CopyMode {
    const v = this.raw(machineId);
    return v === undefined ? (this.memo.get(machineId) ?? 'ask') : modeOf(v);
  }

  allowed(machineId: string): boolean {
    return this.mode(machineId) === 'allow';
  }

  off(machineId: string): boolean {
    return this.mode(machineId) === 'off';
  }

  known(machineId: string): boolean {
    if (this.seen.has(machineId)) return true;
    const v = this.raw(machineId);
    return v === undefined ? this.memo.has(machineId) : v !== null;
  }

  asking(c: CopyAsker): boolean {
    return this.asks.has(c);
  }

  supported(machineId: string): void {
    if (this.known(machineId)) return;
    this.seen.add(machineId);
    this.changed(machineId);
  }

  // Off still answers no: an engine that ignores the SYN's copy:false can still send copies.
  ask(c: CopyAsker): void {
    if (this.pausedHere.has(c.machineId)) {
      this.decided(c.machineId);
      return;
    }
    if (!this.known(c.machineId)) this.mark(c.machineId, 'ask');
    if (this.mode(c.machineId) !== 'ask' || this.dismissed.has(c.machineId)) {
      this.decided(c.machineId);
      return;
    }
    if (this.asks.has(c)) return;
    this.asks.add(c);
    this.changed(c.machineId);
    // Past the frame's window an Allow would land on nothing.
    if (this.askFor !== null) {
      const mine = {};
      this.askTokens.set(c, mine);
      setTimeout(() => {
        if (this.askTokens.get(c) !== mine) return;
        this.askTokens.delete(c);
        if (this.asks.delete(c)) this.changed(c.machineId);
      }, this.askFor);
    }
  }

  allow(machineId: string): void {
    this.set(machineId, 'allow');
  }

  notNow(machineId: string): void {
    this.dismissed.add(machineId);
    this.drop(machineId);
    this.decided(machineId);
  }

  set(machineId: string, mode: CopyMode): void {
    this.mark(machineId, mode);
    if (mode === 'allow') this.dismissed.delete(machineId);
    this.drop(machineId);
    this.decided(machineId);
    for (const fn of [...this.setters]) fn(machineId, mode);
  }

  onSet(fn: (machineId: string, mode: CopyMode) => void): () => void {
    this.setters.add(fn);
    return () => this.setters.delete(fn);
  }

  // A push only ever lowers the mode; one that would raise it changes nothing.
  lower(machineId: string, to: 'ask' | 'off'): void {
    if (RANK[to] < RANK[this.mode(machineId)]) this.set(machineId, to);
  }

  paused(machineId: string): boolean {
    return this.pausedHere.has(machineId);
  }

  // Never changes the mode: Off stays Off.
  pause(machineId: string, on: boolean): void {
    if (on === this.pausedHere.has(machineId)) return;
    if (on) {
      this.pausedHere.add(machineId);
      this.drop(machineId);
    } else this.pausedHere.delete(machineId);
    this.decided(machineId);
  }

  forget(c: CopyAsker): void {
    if (this.asks.delete(c)) this.changed(c.machineId);
  }

  subscribe = (fn: (machineId: string | null) => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  onDecision(fn: (machineId: string | null) => void): () => void {
    this.deciders.add(fn);
    return () => this.deciders.delete(fn);
  }

  close(): void {
    if (typeof window !== 'undefined') window.removeEventListener('storage', this.onStorage);
    this.asks.clear();
    this.listeners.clear();
    this.deciders.clear();
    this.setters.clear();
  }

  private mark(machineId: string, mode: CopyMode): void {
    this.memo.set(machineId, mode);
    try {
      this.store?.setItem(copyKey(this.userId, machineId), stored[mode]);
    } catch {
      // Not kept: this page still follows it (memo).
    }
  }

  private drop(machineId: string): void {
    for (const c of [...this.asks]) if (c.machineId === machineId) this.asks.delete(c);
  }

  private changed(machineId: string | null): void {
    for (const fn of [...this.listeners]) fn(machineId);
  }

  private decided(machineId: string | null): void {
    for (const fn of [...this.deciders]) fn(machineId);
    this.changed(machineId);
  }
}
