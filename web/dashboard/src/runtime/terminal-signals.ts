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
 * Terminal status, the dashboard's side (ADR-0015 §6.7, §10, accepted
 * 2026-12-10; term.js, Status): what a terminal frame says of its program,
 * for the terminal's tab. Display only: none of it moves the keys, switches
 * or reorders anything, or reaches the frame or the engine.
 *
 *   title {s}   the program's title (OSC 0 or 2), shown on a tab of the
 *               user's own machine only, last, after the tab's own label,
 *               machine name and marks, in a style of its own (TabSignals)
 *   status {s}  the program's OSC 7501 state; the tab shows its own word
 *   bell        marks the tab while the user is not looking at it
 *
 * Taken (FrameHost) only from a terminal frame, after acceptFrameEvent's
 * checks (exact window and origin, the schema: an enum, a text of at most
 * 120 bytes with no control, bidi or invisible character). Here each kind
 * is held to SIGNAL_RATE per frame, whatever the frame does (a compromised
 * one included): past it a title or state waits, and the latest waiting is
 * applied as soon as the rate allows, so the tab ends on the program's last
 * word. A title is cleaned again for the chrome (chromeTitle) before React
 * renders it as text. A reload, or the connection leaving open, clears all.
 *
 * Attention: a bell, or a state of blocked, done or error, while the tab is
 * not the one the user is looking at (shown in a pane of a visible page;
 * with LEM_PANES on, also given the keys) marks it until it is. With the
 * user's own Notifications on (notify.ts) and the page hidden it may also
 * raise a notification in fixed words, never for a shared terminal: both go
 * through the user's activity (activity.ts), which lists it in the Activity
 * panel, in this page's memory, until the mark goes. A bell or
 * a state that comes while the tab's connection is not open is dropped.
 */

import { sanitizeText } from '@lem/runtime/lem-wire.js';
import { activityFor } from './activity';
import type { Attention, NotifyAbout } from './notify';

export type ProgramState = 'idle' | 'working' | 'blocked' | 'done' | 'error';

/** The frame messages this module takes (the schema's frame→D title,
 * status and bell). */
export type SignalMessage =
  { v: 1; t: 'title'; s: string } | { v: 1; t: 'status'; s: 'none' | ProgramState } | { v: 1; t: 'bell' };

export const SIGNAL_TYPES: ReadonlySet<string> = new Set(['title', 'status', 'bell']);

/** At most `max` of each kind in any `per` ms, per frame (ADR-0015 §6.7). */
export const SIGNAL_RATE = Object.freeze({ max: 4, per: 1000 });

/** A title's bytes of UTF-8 at most (the schema's cap). */
export const TITLE_MAX = 120;

/** Combining marks kept on one base character at most. */
export const MARKS_MAX = 2;

export interface Signals {
  /** The program's title, cleaned for the tab; '' for none. */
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

/** The store's time and timer (tests give their own). */
export interface Clock {
  now(): number;
  later(fn: () => void, ms: number): unknown;
  cancel(timer: unknown): void;
}

export const REAL_CLOCK: Clock = {
  now: () => performance.now(),
  later: (fn, ms) => setTimeout(fn, ms),
  cancel: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
};

/** At most SIGNAL_RATE.max in any SIGNAL_RATE.per ms. */
class RateGate {
  private readonly times: number[] = [];

  /** Whether one more fits now; if so it is counted. */
  take(now: number): boolean {
    while (this.times.length > 0 && now - (this.times[0] ?? 0) >= SIGNAL_RATE.per) this.times.shift();
    if (this.times.length >= SIGNAL_RATE.max) return false;
    this.times.push(now);
    return true;
  }

  /** How long until one more fits (ms). */
  wait(now: number): number {
    return Math.max(0, (this.times[0] ?? now) + SIGNAL_RATE.per - now);
  }
}

/** A value of which only the latest matters (a title, a state): past the
 * rate it waits, and the latest one waiting is applied as soon as the rate
 * allows. The newest value is never lost, and the rate still holds. */
class LatestGate<T> {
  private readonly gate = new RateGate();
  private pending: { v: T } | null = null;
  private timer: unknown = null;

  constructor(
    private readonly clock: Clock,
    private readonly apply: (v: T) => void,
  ) {}

  offer(v: T): void {
    const now = this.clock.now();
    if (this.timer === null && this.gate.take(now)) {
      this.apply(v);
      return;
    }
    this.pending = { v };
    if (this.timer === null) this.timer = this.clock.later(this.flush, this.gate.wait(now));
  }

  private readonly flush = (): void => {
    this.timer = null;
    const p = this.pending;
    this.pending = null;
    if (p !== null) this.offer(p.v);
  };

  /** Nothing waiting any more (the counts stay). */
  drop(): void {
    if (this.timer !== null) this.clock.cancel(this.timer);
    this.timer = null;
    this.pending = null;
  }
}

const STATES: ReadonlySet<string> = new Set(['idle', 'working', 'blocked', 'done', 'error']);

/** Characters that show nothing, or change how others show: default
 * ignorable code points (Hangul fillers, joiners, variation selectors,
 * tags), format characters (bidi controls among them), controls,
 * surrogates, private use and unassigned ones. */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{Cs}\p{Co}\p{Cn}]/gu;
/** All a title may hold besides: letters and their marks, decimal digits and
 * punctuation of every script, the space, and printable ASCII. No other
 * symbol: no emoji, pictograph, box, arrow or Braille cell that could pass
 * for one of the dashboard's own marks (its dots and icons). */
const NOT_ALLOWED = /[^\p{L}\p{M}\p{Nd}\p{P} -~]/gu;
/** What could pass for the dashboard's own frame around a title: its
 * quotation marks (every opening and closing quote, and the other quote
 * forms), its rule (vertical bars and the letters and punctuation drawn as
 * one), and enclosing marks (a circle or keycap on a letter). */
const FRAME_LOOKALIKES = /[\p{Pi}\p{Pf}\p{Me}„〝-〟＂|¦ǀǁ׀।॥ᛁ‖∣∥⏐│ⵏㅣ︱︳｜￨]/gu;
const MARK = /\p{M}/u;
const BASE = /[\p{L}\p{Nd}]/u;

/** At most MARKS_MAX combining marks on one letter or digit, and none on
 * anything else (at the start, after a space or punctuation). A loop over
 * code points: no regex lookbehind, which an older Safari cannot parse (the
 * whole dashboard would fail to load). */
function capMarks(s: string): string {
  let out = '';
  let base = false;
  let run = 0;
  for (const ch of s) {
    if (MARK.test(ch)) {
      if (!base || run >= MARKS_MAX) continue;
      run++;
    } else {
      base = BASE.test(ch);
      run = 0;
    }
    out += ch;
  }
  return out;
}

/**
 * The title as the tab shows it, in the dashboard's chrome (S2-1 of the
 * review of #303): every kind of space or line break one space, invisible
 * and format characters dropped, only letters, marks, digits, punctuation
 * and printable ASCII kept, nothing like the dashboard's own quotation marks
 * or rule, at most MARKS_MAX marks on a character, spaces collapsed, then
 * cut to TITLE_MAX bytes. The tab shows it in <bdi>.
 *
 * A limit: some real syllables (Indic ones with a nukta, a vowel sign and a
 * nasal) carry three marks, and lose the third.
 */
export function chromeTitle(s: unknown): string {
  if (typeof s !== 'string') return '';
  const t = capMarks(
    s
      .slice(0, 8 * TITLE_MAX)
      .replace(/[\t\n\v\f\r\u0085\p{Z}]/gu, ' ')
      .replace(INVISIBLE, '')
      .replace(NOT_ALLOWED, '')
      .replace(FRAME_LOOKALIKES, ''),
  )
    .replace(/ +/g, ' ')
    .trim();
  return sanitizeText(t, TITLE_MAX).trim();
}

/** One terminal frame's signals. */
export class SignalStore {
  private snap: Signals = NO_SIGNALS;
  private readonly title: LatestGate<string>;
  private readonly status: LatestGate<ProgramState | null>;
  private readonly bell = new RateGate();
  private readonly listeners = new Set<() => void>();
  /** Looked at, the page aside: shown in a pane (TabStrip's active), or with
   * LEM_PANES on, the Workspaces view on the page, its pane shown and its
   * frame given the keys (WorkspaceView's keeper). */
  private shown = false;
  /** Its connection open (the tab's keeper says, as it changes): a bell or a
   * state that comes while it is not is dropped (review of 7d42b7e0, P-1). */
  private live = true;
  meta: SignalMeta | null = null;

  constructor(private readonly clock: Clock = REAL_CLOCK) {
    this.title = new LatestGate(clock, (title) => {
      if (title !== this.snap.title) this.set({ title });
    });
    this.status = new LatestGate(clock, (state) => {
      if (state === this.snap.state) return;
      this.set({ state });
      if (state === 'blocked' || state === 'done' || state === 'error') this.attend(state);
    });
  }

  get snapshot(): Signals {
    return this.snap;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private set(v: Partial<Signals>): void {
    const was = this.snap.attention;
    this.snap = { ...this.snap, ...v };
    if (was && !this.snap.attention) this.attended();
    for (const fn of this.listeners) fn();
    for (const fn of anyListeners) fn();
  }

  /** The attention mark went: so does the activity item. */
  private attended(): void {
    const meta = this.meta;
    if (meta !== null && !meta.guest) activityFor(meta.userId).attended(meta.tabId);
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

  /** Its connection is open, or not: while not, bells and states are dropped. */
  setLive(live: boolean): void {
    this.live = live;
  }

  /** What the program said went with its stream: the frame reloaded, the
   * connection left open, a view ended, a share's access ended. Nothing
   * waiting is applied later. */
  reset(): void {
    this.title.drop();
    this.status.drop();
    if (this.snap === NO_SIGNALS) return;
    if (this.snap.attention) this.attended();
    this.snap = NO_SIGNALS;
    for (const fn of this.listeners) fn();
    for (const fn of anyListeners) fn();
  }

  /** A message the FrameHost took from this terminal's frame. */
  take(m: SignalMessage): void {
    switch (m.t) {
      case 'title':
        this.title.offer(chromeTitle(m.s));
        return;
      case 'status':
        // Not open: what it says is gone with the stream (reset), and no
        // mark or notification comes of it.
        if (!this.live) return;
        this.status.offer(m.s !== 'none' && STATES.has(m.s) ? m.s : null);
        return;
      case 'bell':
        if (!this.live) return;
        // An event, not a value: past the rate the tab is marked already.
        if (!this.bell.take(this.clock.now())) return;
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
    activityFor(meta.userId).terminal(meta, why);
  }
}

const stores = new WeakMap<object, SignalStore>();
const anyListeners = new Set<() => void>();

/** Told of every change of any frame's signals (the workspace list's dots). */
export function subscribeAny(fn: () => void): () => void {
  anyListeners.add(fn);
  return () => anyListeners.delete(fn);
}

/** The signals of one frame, if it has any yet (none made here). */
export function peekSignals(host: object): SignalStore | undefined {
  return stores.get(host);
}

/** The signals of one frame (a FrameHost), made on first use (with `clock`:
 * tests). */
export function signalsOf(host: object, clock: Clock = REAL_CLOCK): SignalStore {
  let s = stores.get(host);
  if (s === undefined) {
    s = new SignalStore(clock);
    stores.set(host, s);
  }
  return s;
}

/** FrameHost's hook: a title, status or bell message from a terminal frame. */
export function takeSignal(host: object, m: SignalMessage): void {
  signalsOf(host).take(m);
}

/** FrameHost's hook: its frame loaded again, so what it said is gone. */
export function resetSignals(host: object): void {
  stores.get(host)?.reset();
}
