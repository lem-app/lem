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
 * Terminal status, the dashboard's side (ADR-0015 §6.7, §10; term.js,
 * Status): what a terminal frame says of its program, for the terminal's
 * tab. Display only: none of it moves the keys, switches or reorders
 * anything, or reaches the frame or the engine.
 *
 *   title {s}   the program's title (OSC 0 or 2), shown as text beside the
 *               tab's own label and machine name, never in their place
 *   status {s}  the program's OSC 7501 state; the tab shows its own word
 *   bell        marks the tab while the user is not looking at it
 *
 * Taken (FrameHost) only from a terminal frame, after acceptFrameEvent's
 * checks (exact window and origin, the schema: an enum, a text of at most
 * 120 bytes with no control, bidi or invisible character). Here each kind
 * is held to SIGNAL_RATE per frame, whatever the frame does (a compromised
 * one included), and a title is cleaned again (sanitizeText) before React
 * renders it as text.
 *
 * Attention: a bell, or a state of blocked, done or error, while the tab is
 * not the one the user is looking at (shown in a pane of a visible page)
 * marks it until it is. With the user's own Notifications on (notify.ts)
 * and the page hidden it may also raise a notification in fixed words,
 * never for a shared terminal.
 */

import { sanitizeText } from '@lem/runtime/lem-wire.js';
import { notifierFor, type Attention, type NotifyAbout } from './notify';

export type ProgramState = 'idle' | 'working' | 'blocked' | 'done' | 'error';

/** The frame messages this module takes (the schema's frame→D title,
 * status and bell). */
export type SignalMessage =
  | { v: 1; t: 'title'; s: string }
  | { v: 1; t: 'status'; s: 'none' | ProgramState }
  | { v: 1; t: 'bell' };

export const SIGNAL_TYPES: ReadonlySet<string> = new Set(['title', 'status', 'bell']);

/** At most `max` of each kind in any `per` ms, per frame (ADR-0015 §6.7). */
export const SIGNAL_RATE = Object.freeze({ max: 4, per: 1000 });

/** A title's bytes of UTF-8 at most (the schema's cap). */
export const TITLE_MAX = 120;

export interface Signals {
  /** The program's title, cleaned; '' for none. */
  readonly title: string;
  readonly state: ProgramState | null;
  /** Rang, or blocked, done or failed, while not looked at. */
  readonly attention: boolean;
}

export const NO_SIGNALS: Signals = Object.freeze({ title: '', state: null, attention: false });

/** Who the tab is, for a notification's words: the dashboard's own label
 * and machine name. */
export interface SignalMeta extends NotifyAbout {
  userId: string;
  /** A shared terminal (someone else's): never a notification. */
  guest: boolean;
}

/** At most max in any per ms. */
class RateGate {
  private readonly times: number[] = [];

  take(now: number): boolean {
    while (this.times.length > 0 && now - (this.times[0] ?? 0) >= SIGNAL_RATE.per) this.times.shift();
    if (this.times.length >= SIGNAL_RATE.max) return false;
    this.times.push(now);
    return true;
  }
}

const STATES: ReadonlySet<string> = new Set(['idle', 'working', 'blocked', 'done', 'error']);

/** The title as the tab shows it: what the text format refuses dropped,
 * one line, at most TITLE_MAX bytes. */
export function cleanTitle(s: unknown): string {
  if (typeof s !== 'string') return '';
  return sanitizeText(s.replace(/\s+/g, ' '), TITLE_MAX).trim();
}

/** One terminal frame's signals. */
export class SignalStore {
  private snap: Signals = NO_SIGNALS;
  private readonly gates = { title: new RateGate(), status: new RateGate(), bell: new RateGate() };
  private readonly listeners = new Set<() => void>();
  /** Shown in a pane (TabStrip's active). */
  private shown = false;
  meta: SignalMeta | null = null;

  get snapshot(): Signals {
    return this.snap;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private set(v: Partial<Signals>): void {
    this.snap = { ...this.snap, ...v };
    for (const fn of this.listeners) fn();
  }

  /** Whether the user is looking at the terminal: shown in a pane of a
   * page that is visible. */
  lookedAt(): boolean {
    return this.shown && (typeof document === 'undefined' || document.visibilityState === 'visible');
  }

  /** The tab is shown in a pane or not; also called again when the page's
   * visibility changes. Looked at, its attention mark goes. */
  setShown(shown: boolean): void {
    this.shown = shown;
    if (this.snap.attention && this.lookedAt()) this.set({ attention: false });
  }

  /** A message the FrameHost took from this terminal's frame. */
  take(m: SignalMessage, now: number = performance.now()): void {
    switch (m.t) {
      case 'title': {
        if (!this.gates.title.take(now)) return;
        const title = cleanTitle(m.s);
        if (title !== this.snap.title) this.set({ title });
        return;
      }
      case 'status': {
        if (!this.gates.status.take(now)) return;
        const state = m.s !== 'none' && STATES.has(m.s) ? m.s : null;
        if (state === this.snap.state) return;
        this.set({ state });
        if (state === 'blocked' || state === 'done' || state === 'error') this.attend(state);
        return;
      }
      case 'bell':
        if (!this.gates.bell.take(now)) return;
        this.attend('bell');
        return;
    }
  }

  private attend(why: Attention): void {
    if (this.lookedAt()) return;
    if (!this.snap.attention) this.set({ attention: true });
    const meta = this.meta;
    // Never for someone else's terminal: its owner's program could raise
    // the guest's notifications.
    if (meta === null || meta.guest) return;
    notifierFor(meta.userId).show(meta, why);
  }
}

const stores = new WeakMap<object, SignalStore>();

/** The signals of one frame (a FrameHost), made on first use. */
export function signalsOf(host: object): SignalStore {
  let s = stores.get(host);
  if (s === undefined) {
    s = new SignalStore();
    stores.set(host, s);
  }
  return s;
}

/** FrameHost's hook: a title, status or bell message from a terminal frame. */
export function takeSignal(host: object, m: SignalMessage): void {
  signalsOf(host).take(m);
}
