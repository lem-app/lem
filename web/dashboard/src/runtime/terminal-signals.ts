// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Display only: nothing here moves the keys, reorders anything, or reaches the frame or the engine.
// Each kind is rate-held per frame, a compromised one included; the latest waiting value is applied
// when the rate allows, so the tab ends on the program's last word.

import { sanitizeText } from '@lem/runtime/lem-wire.js';
import { activityFor } from './activity';
import type { Attention, NotifyAbout } from './notify';

export type ProgramState = 'idle' | 'working' | 'blocked' | 'done' | 'error';

export type SignalMessage =
  { v: 1; t: 'title'; s: string } | { v: 1; t: 'status'; s: 'none' | ProgramState } | { v: 1; t: 'bell' };

export const SIGNAL_TYPES: ReadonlySet<string> = new Set(['title', 'status', 'bell']);

export const SIGNAL_RATE = Object.freeze({ max: 4, per: 1000 });

export const TITLE_MAX = 120;

export const MARKS_MAX = 2;

export const LOOK_MS = 500;

export interface Signals {
  readonly title: string;
  readonly state: ProgramState | null;
  readonly attention: boolean;
}

export const NO_SIGNALS: Signals = Object.freeze({ title: '', state: null, attention: false });

export interface SignalMeta extends NotifyAbout {
  userId: string;
  guest: boolean;
}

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

class RateGate {
  private readonly times: number[] = [];

  take(now: number): boolean {
    while (this.times.length > 0 && now - (this.times[0] ?? 0) >= SIGNAL_RATE.per) this.times.shift();
    if (this.times.length >= SIGNAL_RATE.max) return false;
    this.times.push(now);
    return true;
  }

  wait(now: number): number {
    return Math.max(0, (this.times[0] ?? now) + SIGNAL_RATE.per - now);
  }
}

export class LatestGate<T> {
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

  drop(): void {
    if (this.timer !== null) this.clock.cancel(this.timer);
    this.timer = null;
    this.pending = null;
  }
}

const STATES: ReadonlySet<string> = new Set(['idle', 'working', 'blocked', 'done', 'error']);

// Characters that show nothing or change how others show, bidi controls among them.
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{Cs}\p{Co}\p{Cn}]/gu;
// No other symbol: nothing that could pass for one of the dashboard's own marks.
const NOT_ALLOWED = /[^\p{L}\p{M}\p{Nd}\p{P} -~]/gu;
// What could pass for the dashboard's own quotation marks and rule around a title.
const FRAME_LOOKALIKES = /[\p{Pi}\p{Pf}\p{Me}„〝-〟＂|¦ǀǁ׀।॥ᛁ‖∣∥⏐│ⵏㅣ︱︳｜￨]/gu;
const MARK = /\p{M}/u;
const BASE = /[\p{L}\p{Nd}]/u;

// No regex lookbehind: an older Safari cannot parse it, and the whole dashboard would fail to load.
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

// Some Indic syllables carry three marks and lose the third.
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

// A folder's path. It may hold signs a title may not, but nothing unseen and nothing that turns
// the text around it.
export const FOLDER_MAX = 512;
export function chromeFolder(s: unknown): string {
  if (typeof s !== 'string') return '';
  const t = s.slice(0, 2 * FOLDER_MAX).replace(/[\t\n\v\f\r\u0085\u2028\u2029]/g, ' ');
  return sanitizeText(capMarks(t.replace(INVISIBLE, '')), FOLDER_MAX);
}

export class SignalStore {
  private snap: Signals = NO_SIGNALS;
  private readonly title: LatestGate<string>;
  private readonly status: LatestGate<ProgramState | null>;
  private readonly bell = new RateGate();
  private readonly listeners = new Set<() => void>();
  private shown = false;
  private looking: unknown = null;
  private live = true;
  meta: SignalMeta | null = null;

  constructor(private readonly clock: Clock = REAL_CLOCK) {
    this.title = new LatestGate(clock, (title) => {
      if (title !== this.snap.title) this.set({ title });
    });
    this.status = new LatestGate(clock, (state) => {
      if (state === this.snap.state) return;
      const asked = this.snap.state === 'blocked';
      this.set({ state });
      if (asked && state !== 'done' && state !== 'error') this.answered();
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

  private attended(): void {
    const meta = this.meta;
    if (meta !== null && !meta.guest) activityFor(meta.userId).attended(meta.tabId);
  }

  // A window that shows but is not the one in use is not looked at: its user is in another program.
  private answered(): void {
    const meta = this.meta;
    if (meta !== null && !meta.guest) activityFor(meta.userId).answered(meta.tabId);
  }

  // Back in a window whose keys stayed in a terminal's frame, this page may hear nothing: no focus
  // event, no change of visibility. So while a mark is on the pane that is shown, in a page that is
  // visible, it is looked for on a clock, and no longer than that.
  private watch(): void {
    if (this.looking !== null) return;
    if (!this.snap.attention || !this.shown) return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    this.looking = this.clock.later(() => {
      this.looking = null;
      if (this.snap.attention && this.lookedAt()) this.set({ attention: false });
      else this.watch();
    }, LOOK_MS);
  }

  private unwatch(): void {
    if (this.looking !== null) this.clock.cancel(this.looking);
    this.looking = null;
  }

  lookedAt(): boolean {
    return (
      this.shown &&
      (typeof document === 'undefined' || (document.visibilityState === 'visible' && document.hasFocus()))
    );
  }

  // Also the page's own word that it is visible again, or its window in use.
  setShown(shown: boolean): void {
    this.shown = shown;
    if (this.snap.attention && this.lookedAt()) this.set({ attention: false });
    if (!shown) this.unwatch();
    this.watch();
  }

  setLive(live: boolean): void {
    this.live = live;
  }

  reset(): void {
    this.title.drop();
    this.status.drop();
    this.unwatch();
    if (this.snap === NO_SIGNALS) return;
    if (this.snap.attention) this.attended();
    this.snap = NO_SIGNALS;
    for (const fn of this.listeners) fn();
    for (const fn of anyListeners) fn();
  }

  take(m: SignalMessage): void {
    switch (m.t) {
      case 'title':
        this.title.offer(chromeTitle(m.s));
        return;
      case 'status':
        if (!this.live) return;
        this.status.offer(m.s !== 'none' && STATES.has(m.s) ? m.s : null);
        return;
      case 'bell':
        if (!this.live) return;
        // A bell is an event, not a value: past the rate the tab is marked already.
        if (!this.bell.take(this.clock.now())) return;
        this.attend('bell');
        return;
    }
  }

  // The dashboard has a question over the terminal, whatever its program says of itself.
  ask(): void {
    if (this.live) this.attend('blocked');
  }

  askOver(): void {
    if (this.snap.state !== 'blocked') this.answered();
  }

  private attend(why: Attention): void {
    if (this.lookedAt()) return;
    if (!this.snap.attention) this.set({ attention: true });
    this.watch();
    const meta = this.meta;
    // Never for someone else's terminal: its owner's program could raise the guest's notifications.
    if (meta === null || meta.guest) return;
    activityFor(meta.userId).terminal(meta, why);
  }
}

const stores = new WeakMap<object, SignalStore>();
const anyListeners = new Set<() => void>();

export function subscribeAny(fn: () => void): () => void {
  anyListeners.add(fn);
  return () => anyListeners.delete(fn);
}

export function peekSignals(host: object): SignalStore | undefined {
  return stores.get(host);
}

export function signalsOf(host: object, clock: Clock = REAL_CLOCK): SignalStore {
  let s = stores.get(host);
  if (s === undefined) {
    s = new SignalStore(clock);
    stores.set(host, s);
  }
  return s;
}

export function takeSignal(host: object, m: SignalMessage): void {
  signalsOf(host).take(m);
}

export function resetSignals(host: object): void {
  stores.get(host)?.reset();
}
