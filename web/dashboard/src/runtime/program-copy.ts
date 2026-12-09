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
 * (copy_ask, which carries no text and grants nothing) and say that its
 * engine carries copies (copy_supported, which grants nothing either); it
 * learns the decision from init's copy and copy_off and from copy messages,
 * which it takes from its parent at the dashboard's origin only.
 *
 * Three modes: Ask first (the default), Allowed, Off. Off also keeps the
 * engine from watching the machine's terminals for this browser: the frame's
 * SYN declines copies (term.js synCopyMember). The key holds 'allow',
 * 'off', or 'asked' (Ask first, kept once a frame asked or the user chose
 * it): the setting is shown once an engine of the machine said it carries
 * copies (in this page, nothing kept), or a frame asked; until then it would
 * promise nothing.
 */

export const COPY_KEY = 'lem.workspace.copy.v1.';

export const copyKey = (userId: string, machineId: string): string => `${COPY_KEY}${userId}.${machineId}`;

export type CopyMode = 'ask' | 'allow' | 'off';

const stored: Record<CopyMode, string> = { ask: 'asked', allow: 'allow', off: 'off' };

/** Modes from the most closed. */
const RANK: Record<CopyMode, number> = { off: 0, ask: 1, allow: 2 };

const modeOf = (v: string | null | undefined): CopyMode =>
  v === 'allow' ? 'allow' : v === 'off' ? 'off' : 'ask';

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
  /** A mode set in this page's chrome (set): open tabs of the machine are
   * told of a lowered one (ADR-0014 §9). */
  private readonly setters = new Set<(machineId: string, mode: CopyMode) => void>();
  /** Where the browser keeps no storage: this page's modes (a key: the
   * machine is known). */
  private readonly memo = new Map<string, CopyMode>();
  /** Machines whose engine said it carries copies, in this page: shows the
   * setting without keeping anything (the workspace keeps nothing a user
   * did not choose; a reload learns it again from the next SYN reply). */
  private readonly seen = new Set<string>();
  private readonly onStorage: (e: StorageEvent) => void;
  /** How long a question stays up, if it expires (a tab shell's: the frame
   * takes its answer only that long, term.js PROGRAM_COPY.offerFor). */
  private readonly askFor: number | null;
  /** Each expiring question's own mark, so an old timer ends only its own. */
  private readonly askTokens = new Map<CopyAsker, object>();
  /** Machines whose copies a tab's Program copy switch has paused, in this
   * page only (ADR-0014 §9). The mode underneath is untouched, so turning
   * the switch on again gives back exactly that mode, as lowered since. */
  private readonly pausedHere = new Set<string>();

  constructor(store: Storage | null, userId: string, opts: { askFor?: number } = {}) {
    this.store = store;
    this.userId = userId;
    this.askFor = opts.askFor ?? null;
    // Another tab of this browser changed the mode: its frames here learn it too.
    this.onStorage = (e: StorageEvent) => {
      const prefix = copyKey(userId, '');
      if (e.key === null) this.decided(null);
      else if (!e.key.startsWith(prefix)) return;
      else if (modeOf(e.oldValue) !== modeOf(e.newValue)) this.decided(e.key.slice(prefix.length));
      else this.changed(e.key.slice(prefix.length));
    };
    if (typeof window !== 'undefined') window.addEventListener('storage', this.onStorage);
  }

  /** The stored value for the machine, or null; undefined: storage refused. */
  private raw(machineId: string): string | null | undefined {
    try {
      if (this.store !== null) return this.store.getItem(copyKey(this.userId, machineId));
    } catch {
      // Storage refused: this page's.
    }
    return undefined;
  }

  /** The machine's mode in this browser. */
  mode(machineId: string): CopyMode {
    const v = this.raw(machineId);
    return v === undefined ? (this.memo.get(machineId) ?? 'ask') : modeOf(v);
  }

  /** Whether programs on the machine may copy here. */
  allowed(machineId: string): boolean {
    return this.mode(machineId) === 'allow';
  }

  /** Whether program copy is Off for the machine here. */
  off(machineId: string): boolean {
    return this.mode(machineId) === 'off';
  }

  /** Whether the machine's page shows the setting: an engine of the
   * machine said it carries copies, a frame here asked, or a mode was set. */
  known(machineId: string): boolean {
    if (this.seen.has(machineId)) return true;
    const v = this.raw(machineId);
    return v === undefined ? this.memo.has(machineId) : v !== null;
  }

  /** Whether this pane shows the question. */
  asking(c: CopyAsker): boolean {
    return this.asks.has(c);
  }

  /** A terminal frame's engine carries program copies (copy_supported): the
   * machine's page shows the setting, at Ask first unless one was set. It
   * grants nothing, and is kept in this page only. */
  supported(machineId: string): void {
    if (this.known(machineId)) return;
    this.seen.add(machineId);
    this.changed(machineId);
  }

  /** A terminal frame asked (copy_ask). It grants nothing: the question is
   * shown, unless the machine is allowed already (the frame is told again),
   * Off (told no: an engine that ignores the SYN's copy:false can still
   * send copies), or Not now was chosen in this page (told no again). */
  ask(c: CopyAsker): void {
    if (this.pausedHere.has(c.machineId)) {
      // Paused: no question; the frame is told so again.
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
    // Past the frame's window an Allow would land on nothing: the question
    // goes, and the frame's next copy asks again.
    if (this.askFor !== null) {
      const mine = {};
      this.askTokens.set(c, mine);
      setTimeout(() => {
        if (this.askTokens.get(c) !== mine) return; // asked again since
        this.askTokens.delete(c);
        if (this.asks.delete(c)) this.changed(c.machineId);
      }, this.askFor);
    }
  }

  /** Allow for this machine (a click in the dashboard). */
  allow(machineId: string): void {
    this.set(machineId, 'allow');
  }

  /** Not now: no question for the machine again in this page, and the
   * frames drop the write they hold. Kept in this page only. */
  notNow(machineId: string): void {
    this.dismissed.add(machineId);
    this.drop(machineId);
    this.decided(machineId);
  }

  /** The machine's page: Ask first, Allowed or Off. */
  set(machineId: string, mode: CopyMode): void {
    this.mark(machineId, mode);
    if (mode === 'allow') this.dismissed.delete(machineId);
    this.drop(machineId);
    this.decided(machineId);
    for (const fn of [...this.setters]) fn(machineId, mode);
  }

  /** Called with each mode set in this page (set, allow), not with one
   * another tab of this browser set: that tab tells its own. */
  onSet(fn: (machineId: string, mode: CopyMode) => void): () => void {
    this.setters.add(fn);
    return () => this.setters.delete(fn);
  }

  /** A tab shell's push (tab.copy, ADR-0014 §9): the mode only ever goes
   * down (Allowed, Ask first, Off); a push that would raise it changes
   * nothing. */
  lower(machineId: string, to: 'ask' | 'off'): void {
    if (RANK[to] < RANK[this.mode(machineId)]) this.set(machineId, to);
  }

  /** Whether a tab's Program copy switch has paused the machine's copies
   * in this page. */
  paused(machineId: string): boolean {
    return this.pausedHere.has(machineId);
  }

  /** A tab's Program copy switch (ADR-0014 §9): on pauses the machine's
   * program copies in this page (no write, no question; frames are told
   * paused), off gives back the mode underneath. It never changes the
   * mode, so it can restore only what the page holds: Off stays Off. */
  pause(machineId: string, on: boolean): void {
    if (on === this.pausedHere.has(machineId)) return;
    if (on) {
      this.pausedHere.add(machineId);
      this.drop(machineId);
    } else this.pausedHere.delete(machineId);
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
