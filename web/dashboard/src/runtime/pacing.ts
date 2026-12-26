// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A page that restores many panes would ask for all their permits at once and the control plane
// would refuse the later ones. Every first connection of a pane takes its turn here instead, at a
// pace the control plane's own limits leave room for.

export const START_GAP_MS = 500;
export const BUCKET = 16;
export const REFILLS_PER_MIN = 7;
// Rounded up, so the pace is never over the stated one.
export const REFILL_MS = Math.ceil(60_000 / REFILLS_PER_MIN);
export const RESOURCE_STARTS = 7;
export const RESOURCE_WINDOW_MS = 5 * 60 * 1000;
// The frames of a page may share one thread (Safari): what a frame or its connection has to do in
// a set time then waits behind every other that loads. A few load together; of more than that, two
// at a time: four at a time, some found no direct path in time.
export const LOADING_AT_ONCE = 4;
export const LOADING_OF_MANY = 2;
// What a machine's own connection (runtime/machine-channel.ts) leaves in the bucket for panes.
export const LEFT_FOR_PANES = BUCKET / 2;
// Such a connection turned away waits this long. The control plane counts a user's permit requests
// by the minute, and one refused for its terminal has still been counted for the user.
export const UNSEEN_HOLD_MS = 60_000;

export interface Waiter {
  readonly resource: string;
  readonly shown: () => boolean;
  readonly seq: number;
  // A connection nobody sees: a pane never waits for one.
  readonly unseen: boolean;
}

interface State {
  tokens: number;
  // The time the next token is counted from.
  at: number;
  last: number;
  hold: number;
  lastUnseen: number;
  holdUnseen: number;
  recent: Map<string, number[]>;
}

function refill(s: State, t: number): void {
  if (s.tokens >= BUCKET) {
    s.at = t;
    return;
  }
  const n = Math.floor((t - s.at) / REFILL_MS);
  if (n <= 0) return;
  s.tokens = Math.min(BUCKET, s.tokens + n);
  s.at = s.tokens >= BUCKET ? t : s.at + n * REFILL_MS;
}

function started(s: State, resource: string, t: number): number[] {
  const list = (s.recent.get(resource) ?? []).filter((x) => t - x < RESOURCE_WINDOW_MS);
  s.recent.set(resource, list);
  return list;
}

interface Candidate {
  w: Waiter;
  at: number;
  shown: boolean;
}

function before(a: Candidate, b: Candidate): boolean {
  if (a.w.unseen !== b.w.unseen) return b.w.unseen;
  return a.shown !== b.shown ? a.shown : a.w.seq < b.w.seq;
}

// The waiter that starts next and when, as seen at t. A pane on screen goes before one that is
// not, but a resource that has had its starts does not hold the others up.
function next(s: State, waiting: readonly Waiter[], t: number): { w: Waiter; at: number } | null {
  refill(s, t);
  // A count below what is needed (charge takes it below nothing) is first made up, a refill at a time.
  const having = (n: number) => (s.tokens >= n ? t : s.at + (n - s.tokens) * REFILL_MS);
  const pane = Math.max(t, s.last + START_GAP_MS, s.hold, having(1));
  const unseen = Math.max(pane, s.lastUnseen + START_GAP_MS, s.holdUnseen, having(1 + LEFT_FOR_PANES));
  let best: Candidate | null = null;
  for (const w of waiting) {
    const all = w.unseen ? unseen : pane;
    const list = started(s, w.resource, all);
    const room =
      list.length < RESOURCE_STARTS ? all : (list[list.length - RESOURCE_STARTS] ?? 0) + RESOURCE_WINDOW_MS;
    const c = { w, at: Math.max(all, room), shown: w.shown() };
    if (best === null || c.at < best.at || (c.at === best.at && before(c, best))) best = c;
  }
  return best;
}

// One permit request leaves at t.
function spend(s: State, t: number, unseen: boolean): void {
  refill(s, t);
  s.tokens--;
  if (unseen) s.lastUnseen = t;
  else s.last = t;
}

function start(s: State, w: Waiter, t: number): void {
  spend(s, t, w.unseen);
  if (!w.unseen) started(s, w.resource, t).push(t);
}

// The rules alone: every method is told the time, and nothing here sets a timer.
export class Pacer {
  private s: State = {
    tokens: BUCKET,
    at: 0,
    last: -Infinity,
    hold: -Infinity,
    lastUnseen: -Infinity,
    holdUnseen: -Infinity,
    recent: new Map(),
  };
  private waiting: Waiter[] = [];
  private seq = 0;

  add(resource: string, shown: () => boolean, unseen = false): Waiter {
    const w = { resource, shown, seq: ++this.seq, unseen };
    this.waiting.push(w);
    return w;
  }

  remove(w: Waiter): void {
    this.waiting = this.waiting.filter((x) => x !== w);
  }

  clear(): Waiter[] {
    const all = this.waiting;
    this.waiting = [];
    return all;
  }

  get size(): number {
    return this.waiting.length;
  }

  // The waiter whose turn it is at `now`, already charged for; null when none may start yet.
  take(now: number): Waiter | null {
    const n = next(this.s, this.waiting, now);
    if (n === null || n.at > now) return null;
    this.remove(n.w);
    start(this.s, n.w, now);
    return n.w;
  }

  wakeIn(now: number): number | null {
    const n = next(this.s, this.waiting, now);
    return n === null ? null : Math.max(0, n.at - now);
  }

  // How long each waiter has left, if nothing else joins or leaves.
  etas(now: number): Map<Waiter, number> {
    const s: State = { ...this.s, recent: new Map([...this.s.recent].map(([k, v]) => [k, [...v]])) };
    let left = [...this.waiting];
    const out = new Map<Waiter, number>();
    let t = now;
    for (;;) {
      const n = next(s, left, t);
      if (n === null) return out;
      t = n.at;
      start(s, n.w, t);
      out.set(n.w, t - now);
      left = left.filter((x) => x !== n.w);
    }
  }

  // A permit request that waited for no turn (a pane that found no direct path asks again, for
  // the relay) is counted all the same: the starts after it wait for what it took. It is the
  // same start of its resource asking a second time, so the resource's own count is left alone.
  charge(now: number, unseen = false): void {
    spend(this.s, now, unseen);
  }

  // A request the control plane turned away issued nothing, so it costs nothing. The next start
  // waits a refill's time all the same: the control plane's count is shared with this person's
  // other pages, and asking again at once would only be refused again. A connection nobody sees
  // waits longer, and holds up no pane.
  uncharge(now: number, unseen = false): void {
    refill(this.s, now);
    this.s.tokens = Math.min(BUCKET, this.s.tokens + 1);
    if (unseen) this.s.holdUnseen = now + UNSEEN_HOLD_MS;
    else this.s.hold = now + REFILL_MS;
  }

  // A start that asked for nothing: the control plane has not heard of it, so nothing waits for it.
  unused(resource: string, now: number, unseen = false): void {
    refill(this.s, now);
    this.s.tokens = Math.min(BUCKET, this.s.tokens + 1);
    if (!unseen) started(this.s, resource, now).pop();
  }

  // A start turned away: its request, and its place in its resource's count.
  refund(resource: string, now: number, unseen = false): void {
    this.uncharge(now, unseen);
    if (!unseen) started(this.s, resource, now).pop();
  }
}

export interface Turn {
  // True when the start may go ahead; false when it left the queue or the queue ended.
  readonly granted: Promise<boolean>;
  leave(): void;
}

// What a connection asks of the queue.
export interface Starts {
  enter(resource: string, shown: () => boolean, say: (seconds: number) => void): Turn;
  load(shown: () => boolean): Turn;
  unused(resource: string): void;
  refund(resource: string): void;
  charge(): void;
  uncharge(): void;
}

// The frames that load, and those that wait to.
class Loads {
  private readonly waiting = new Map<() => boolean, (ok: boolean) => void>();
  private loading = 0;

  get idle(): boolean {
    return this.loading === 0 && this.waiting.size === 0;
  }

  add(key: () => boolean, grant: (ok: boolean) => void): void {
    this.waiting.set(key, grant);
  }

  leave(key: () => boolean): void {
    const grant = this.waiting.get(key);
    if (grant === undefined) this.loading--;
    else {
      this.waiting.delete(key);
      grant(false);
    }
  }

  next(): void {
    const room = () =>
      this.loading + this.waiting.size > LOADING_AT_ONCE ? LOADING_OF_MANY : LOADING_AT_ONCE;
    while (this.waiting.size > 0 && this.loading < room()) {
      const all = [...this.waiting];
      const next = all.find(([shown]) => shown()) ?? all[0];
      if (next === undefined) return;
      this.waiting.delete(next[0]);
      this.loading++;
      next[1](true);
    }
  }

  end(): void {
    for (const grant of this.waiting.values()) grant(false);
    this.waiting.clear();
  }
}

const TICK_MS = 1_000;
// A shorter wait is not worth saying: the pane would show it and take it back at once.
export const SAY_FROM_MS = 1_000;

// Not the wall clock: set back by an hour, it would hold every waiter for that hour.
const steady = (): number => performance.now();

// The page's one queue. It ends with the sign-in: nothing waits in it afterwards, and nothing
// that joins afterwards is ever started.
export class StartQueue implements Starts {
  private readonly pacer = new Pacer();
  private readonly held = new Map<
    Waiter,
    { grant: (ok: boolean) => void; say: (s: number) => void; said: number }
  >();
  private readonly loads = new Loads();
  private readonly unseenLoads = new Loads();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly signal: AbortSignal;
  private readonly now: () => number;
  // The same queue, for a connection nobody sees: it gives way to every pane.
  readonly unseen: Starts = {
    enter: (resource, shown, say) => this.join(resource, shown, say, true),
    load: (shown) => this.loadIn(this.unseenLoads, shown),
    unused: (resource) => this.told((now) => this.pacer.unused(resource, now, true)),
    refund: (resource) => this.told((now) => this.pacer.refund(resource, now, true)),
    charge: () => this.told((now) => this.pacer.charge(now, true)),
    uncharge: () => this.told((now) => this.pacer.uncharge(now, true)),
  };

  constructor(signal: AbortSignal, now: () => number = steady) {
    this.signal = signal;
    this.now = now;
    signal.addEventListener('abort', () => this.end(), { once: true });
  }

  // `say` is told the seconds left whenever that number changes, from the first time the wait is
  // a second or more: once told, it is told to the end, so what shows it does not come and go.
  enter(resource: string, shown: () => boolean, say: (seconds: number) => void): Turn {
    return this.join(resource, shown, say, false);
  }

  private join(
    resource: string,
    shown: () => boolean,
    say: (seconds: number) => void,
    unseen: boolean,
  ): Turn {
    if (this.signal.aborted) return { granted: Promise.resolve(false), leave: () => {} };
    const w = this.pacer.add(resource, shown, unseen);
    let grant: (ok: boolean) => void = () => {};
    const granted = new Promise<boolean>((r) => (grant = r));
    this.held.set(w, { grant, say, said: 0 });
    this.pump();
    return {
      granted,
      leave: () => {
        if (!this.held.delete(w)) return;
        this.pacer.remove(w);
        grant(false);
        this.pump();
      },
    };
  }

  // A frame's turn to load, before its connection's turn to start: its place is taken until it
  // leaves.
  load(shown: () => boolean): Turn {
    return this.loadIn(this.loads, shown);
  }

  private loadIn(loads: Loads, shown: () => boolean): Turn {
    if (this.signal.aborted) return { granted: Promise.resolve(false), leave: () => {} };
    const key = () => shown();
    let grant: (ok: boolean) => void = () => {};
    const granted = new Promise<boolean>((r) => (grant = r));
    loads.add(key, grant);
    this.loadNext();
    let left = false;
    return {
      granted,
      leave: () => {
        if (left) return;
        left = true;
        loads.leave(key);
        this.loadNext();
      },
    };
  }

  private loadNext(): void {
    this.loads.next();
    if (this.loads.idle) this.unseenLoads.next();
  }

  unused(resource: string): void {
    this.told((now) => this.pacer.unused(resource, now));
  }

  refund(resource: string): void {
    this.told((now) => this.pacer.refund(resource, now));
  }

  charge(): void {
    this.told((now) => this.pacer.charge(now));
  }

  uncharge(): void {
    this.told((now) => this.pacer.uncharge(now));
  }

  private told(what: (now: number) => void): void {
    if (this.signal.aborted) return;
    what(this.now());
    this.pump();
  }

  private pump(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.signal.aborted) return;
    const now = this.now();
    for (let w = this.pacer.take(now); w !== null; w = this.pacer.take(now)) {
      const h = this.held.get(w);
      this.held.delete(w);
      h?.grant(true);
    }
    for (const [w, ms] of this.pacer.etas(now)) {
      const h = this.held.get(w);
      const s = Math.max(1, Math.ceil(ms / 1000));
      if (h === undefined || h.said === s || (h.said === 0 && ms < SAY_FROM_MS)) continue;
      h.said = s;
      h.say(s);
    }
    const wake = this.pacer.wakeIn(now);
    if (wake !== null) this.timer = setTimeout(() => this.pump(), Math.min(wake, TICK_MS));
  }

  private end(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.pacer.clear();
    const all = [...this.held.values()];
    this.held.clear();
    for (const h of all) h.grant(false);
    this.loads.end();
    this.unseenLoads.end();
  }
}
