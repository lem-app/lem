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
 * Program copy (OSC 52), the dashboard's side (ADR-0003 §9.1): whether this
 * browser lets programs on a machine copy to its clipboard. The clipboard is
 * this device's, so the decision is this browser's, per user and machine, in
 * the dashboard's own localStorage (removed at sign-out with the rest of
 * lem.workspace). Only the dashboard's own chrome sets it: Allow in a pane
 * (CopyAsk) and the machine's page. A terminal frame can only ask
 * (copy_ask, which carries no text and grants nothing); it learns the
 * decision from init's copy and copy messages, which it takes from its
 * parent at the dashboard's origin only.
 *
 * The key holds 'allow', or 'asked' once a frame here has asked for the
 * machine: the machine's page shows the setting only then (a program copy
 * reaches a frame only where the engine lets one out; until one has, the
 * setting would promise nothing).
 */

export const COPY_KEY = 'lem.workspace.copy.v1.';

export const copyKey = (userId: string, machineId: string): string => `${COPY_KEY}${userId}.${machineId}`;

/** A connection that asked: told again when the decision is made. */
export interface CopyAsker {
  readonly machineId: string;
}

export class ProgramCopy {
  private readonly store: Storage | null;
  private readonly userId: string;
  /** Not now: no question for this machine again in this page. */
  private readonly dismissed = new Set<string>();
  /** The panes asking now. */
  private readonly asks = new Set<CopyAsker>();
  /** The question shown or hidden, or a decision: the UI. */
  private readonly listeners = new Set<(machineId: string | null) => void>();
  /** A decision (or a frame to be told it again): the connections. */
  private readonly deciders = new Set<(machineId: string | null) => void>();
  /** Where the browser keeps no storage: this page's decisions (a key:
   * the machine was asked for). */
  private readonly memo = new Map<string, boolean>();
  private readonly onStorage: (e: StorageEvent) => void;

  constructor(store: Storage | null, userId: string) {
    this.store = store;
    this.userId = userId;
    // Another tab of this browser allowed or revoked: its frames here learn it too.
    this.onStorage = (e: StorageEvent) => {
      const prefix = copyKey(userId, '');
      if (e.key === null) this.decided(null);
      else if (!e.key.startsWith(prefix)) return;
      else if ((e.oldValue === 'allow') !== (e.newValue === 'allow'))
        this.decided(e.key.slice(prefix.length));
      else this.changed(e.key.slice(prefix.length));
    };
    if (typeof window !== 'undefined') window.addEventListener('storage', this.onStorage);
  }

  /** Whether programs on the machine may copy here. */
  allowed(machineId: string): boolean {
    try {
      if (this.store !== null) return this.store.getItem(copyKey(this.userId, machineId)) === 'allow';
    } catch {
      // Storage refused: this page's decision.
    }
    return this.memo.get(machineId) ?? false;
  }

  /** Whether a frame here has asked for the machine (or it is allowed):
   * whether its page shows the setting. */
  asked(machineId: string): boolean {
    try {
      if ((this.store?.getItem(copyKey(this.userId, machineId)) ?? null) !== null) return true;
    } catch {
      // Storage refused: this page's.
    }
    return this.memo.has(machineId);
  }

  /** Whether this pane shows the question. */
  asking(c: CopyAsker): boolean {
    return this.asks.has(c);
  }

  /** A terminal frame asked (copy_ask). It grants nothing: the question is
   * shown, unless the machine is allowed already (the frame is told again)
   * or Not now was chosen in this page (the frame is told no again). */
  ask(c: CopyAsker): void {
    if (!this.asked(c.machineId)) this.mark(c.machineId, false);
    if (this.allowed(c.machineId) || this.dismissed.has(c.machineId)) {
      this.decided(c.machineId);
      return;
    }
    if (this.asks.has(c)) return;
    this.asks.add(c);
    this.changed(c.machineId);
  }

  /** Allow for this machine (a click in the dashboard). */
  allow(machineId: string): void {
    this.set(machineId, true);
  }

  /** Not now: no question for the machine again in this page, and the
   * frames drop the write they hold. */
  notNow(machineId: string): void {
    this.dismissed.add(machineId);
    this.drop(machineId);
    this.decided(machineId);
  }

  /** The machine's page: Allowed or Ask. */
  set(machineId: string, allowed: boolean): void {
    this.mark(machineId, allowed);
    if (allowed) this.dismissed.delete(machineId);
    this.drop(machineId);
    this.decided(machineId);
  }

  /** A pane's connection ended: it asks no more. */
  forget(c: CopyAsker): void {
    if (this.asks.delete(c)) this.changed(c.machineId);
  }

  /** Called with the machine whose decision or question changed; null: any. */
  subscribe = (fn: (machineId: string | null) => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  /** Called with the machine whose decision is to be told its frames
   * (again); null: any. A question shown is not one. */
  onDecision(fn: (machineId: string | null) => void): () => void {
    this.deciders.add(fn);
    return () => this.deciders.delete(fn);
  }

  close(): void {
    if (typeof window !== 'undefined') window.removeEventListener('storage', this.onStorage);
    this.asks.clear();
    this.listeners.clear();
    this.deciders.clear();
  }

  /** Kept: 'allow', or 'asked' (Ask). */
  private mark(machineId: string, allowed: boolean): void {
    this.memo.set(machineId, allowed);
    try {
      this.store?.setItem(copyKey(this.userId, machineId), allowed ? 'allow' : 'asked');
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
