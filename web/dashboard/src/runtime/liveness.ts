// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Whether a frame's document still runs, by asking it. Only silence is acted on, and only by the
// owner of this object (the frame's connection): an answer proves nothing but that the frame's
// event loop turns, and an app's script can send or withhold it at will.

export const PING_EVERY_MS = 5_000;
export const MISSES_MAX = 2;
// A round whose end comes later than this was not timed by a running clock (a hidden tab's slowed
// timers, a laptop asleep, this page's own long task): the frame may have been held just as long,
// so its silence in that round says nothing.
export const HELD_MS = 2_000;

export interface LivenessClock {
  now(): number;
  later(fn: () => void, ms: number): unknown;
  cancel(timer: unknown): void;
}

// The wall clock: it keeps counting while the machine sleeps, so a round that spans a sleep reads
// as held. A clock set forward only forgives a round; set back, it changes nothing.
const WALL_CLOCK: LivenessClock = {
  now: () => Date.now(),
  later: (fn, ms) => setTimeout(fn, ms),
  cancel: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
};

export interface LivenessEvents {
  ping(): void;
  // One ping went unanswered (true), or the frame answered again (false).
  quiet(on: boolean): void;
  // MISSES_MAX pings in a row went unanswered. Nothing more is sent until start() is called again.
  // Without it silence is only told: the pings go on, and an answer takes it back.
  dead?(): void;
}

export class Liveness {
  private on = false;
  private timer: unknown = null;
  private due = 0;
  private asked = false;
  private missed = 0;

  constructor(
    private readonly events: LivenessEvents,
    private readonly clock: LivenessClock = WALL_CLOCK,
  ) {}

  get running(): boolean {
    return this.on;
  }

  // The first ping goes a full round later: the frame has just shown that it runs (its connection
  // opened), or the page has just been shown again and the frame gets the time to wake up.
  start(): void {
    if (this.on) return;
    this.on = true;
    this.asked = false;
    this.missed = 0;
    this.wait();
  }

  stop(): void {
    if (this.timer !== null) this.clock.cancel(this.timer);
    this.timer = null;
    this.on = false;
    this.asked = false;
    this.missed = 0;
  }

  // The caller has already checked that it came from the pinged frame's own window.
  pong(): boolean {
    if (!this.asked) return false;
    this.asked = false;
    if (this.missed > 0) {
      this.missed = 0;
      this.events.quiet(false);
    }
    return true;
  }

  private wait(): void {
    this.due = this.clock.now() + PING_EVERY_MS;
    this.timer = this.clock.later(this.round, PING_EVERY_MS);
  }

  // Its own state is settled before anything is told: what is told may start or stop this object.
  private readonly round = (): void => {
    this.timer = null;
    const held = this.clock.now() - this.due > HELD_MS;
    const miss = this.asked && !held;
    const dead = this.events.dead;
    if (miss && this.missed + 1 >= MISSES_MAX && dead !== undefined) {
      this.stop();
      dead.call(this.events);
      return;
    }
    const first = miss && this.missed === 0;
    if (miss) this.missed++;
    this.asked = true;
    this.wait();
    if (first) this.events.quiet(true);
    if (this.on && this.asked) this.events.ping();
  };
}
