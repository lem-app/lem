// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The control plane takes so many requests a minute from one person, and Lock's come out of the same
// allowance as starting a terminal. So a press goes at once, what follows from one leaves room for the
// next, and what the page does by itself waits for all of them.

import type { Timers } from '@/api/operations';
import { LockStop } from './stop';

const MINUTE = 60;
// Of the 60 that the control plane takes in a minute. Other pages and other work spend from it too, so
// these are no promise that it never refuses. A press has room for three machines to be locked, unlocked
// and locked again at once, and leaves some for starting a terminal.
const ROOM = { press: 50, page: 20 } as const;
// Both are of one pool, and this is the most that Lock lets it come to, whoever asks. The rest is for a
// terminal that is started at that very moment.
const MOST = 54;
// press: the rest of what a person pressed for. page: nobody did.
export type Level = keyof typeof ROOM;

interface Waiting {
  level: Level;
  cost: number;
  go: () => void;
  stop: (e: Error) => void;
}

interface Slot {
  n: number;
  go: () => void;
  stop: (e: Error) => void;
}

export class Pace {
  // When each request of the last minute went, in Unix seconds.
  private sent: number[] = [];
  // Given to what is under way, and perhaps not all sent yet.
  private given = 0;
  private until = 0;
  private over = false;
  private timer: unknown;
  private readonly waiting: Waiting[] = [];
  private readonly slots: Slot[] = [];

  constructor(
    private readonly now: () => number,
    private readonly timers: Timers,
  ) {}

  // Before each request of Lock's, which goes once this resolves. Once the control plane has said that it
  // takes no more for now, it is not asked.
  async slot(n = 1): Promise<void> {
    if (this.over) throw new LockStop('refused');
    await new Promise<void>((go, stop) => {
      this.slots.push({ n, go, stop });
      this.next();
    });
  }

  // A request that is not Lock's to hold back, and comes out of the same allowance.
  count(n = 1): void {
    this.recent();
    for (let i = 0; i < n; i++) this.sent.push(this.now());
  }

  // It refused one for there being too many.
  refused(): LockStop {
    this.until = this.now() + MINUTE;
    this.next();
    return new LockStop('busy');
  }

  get busy(): boolean {
    const left = this.until - this.now();
    // More than a minute: the clock was set back since.
    return left > 0 && left <= MINUTE;
  }

  // Resolves once there is room for this many, with what gives the place back.
  async room(level: Level, want: number): Promise<() => void> {
    if (this.over) throw new LockStop('refused');
    const cost = Math.min(want, ROOM[level]);
    await new Promise<void>((go, stop) => {
      this.waiting.push({ level, cost, go, stop });
      this.next();
    });
    let back = false;
    return () => {
      if (back) return;
      back = true;
      this.given -= cost;
      this.next();
    };
  }

  close(): void {
    this.over = true;
    this.timers.clear(this.timer);
    for (const w of [...this.slots.splice(0), ...this.waiting.splice(0)]) w.stop(new LockStop('refused'));
  }

  private recent(): void {
    const now = this.now();
    this.sent = this.sent.filter((t) => t <= now && now - t < MINUTE);
  }

  private next(): void {
    if (this.over) return;
    this.timers.clear(this.timer);
    const now = this.now();
    this.recent();
    if (this.busy) for (const s of this.slots.splice(0)) s.stop(new LockStop('busy'));
    for (let s = this.slots[0]; s !== undefined && this.sent.length + s.n <= MOST; s = this.slots[0]) {
      this.slots.shift();
      this.count(s.n);
      s.go();
    }
    while (!this.busy) {
      // What a person pressed for goes before what nobody did.
      const w = this.waiting.find((x) => x.level === 'press') ?? this.waiting[0];
      if (w === undefined || this.sent.length + this.given + w.cost > ROOM[w.level]) break;
      this.waiting.splice(this.waiting.indexOf(w), 1);
      this.given += w.cost;
      w.go();
    }
    if (this.waiting.length === 0 && this.slots.length === 0) return;
    const at = this.busy ? this.until : (this.sent[0] ?? now) + MINUTE;
    this.timer = this.timers.set(() => this.next(), Math.max(at - now, 1) * 1000);
  }
}
