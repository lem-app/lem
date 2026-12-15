// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { describe, expect, it } from 'vitest';
import { HELD_MS, Liveness, MISSES_MAX, PING_EVERY_MS, type LivenessClock } from './liveness';

/** A clock the test moves: timers fire when it is told the time, late if it is told late. */
function clock() {
  let now = 1_000_000;
  let timers: { at: number; fn: () => void }[] = [];
  const c: LivenessClock = {
    now: () => now,
    later: (fn, ms) => {
      const t = { at: now + ms, fn };
      timers.push(t);
      return t;
    },
    cancel: (t) => {
      timers = timers.filter((x) => x !== t);
    },
  };
  const run = () => {
    for (;;) {
      const due = timers.filter((t) => t.at <= now).sort((a, b) => a.at - b.at)[0];
      if (due === undefined) return;
      timers = timers.filter((t) => t !== due);
      due.fn();
    }
  };
  return {
    c,
    /** Time passes ms at a time, every timer firing when due. */
    pass: (ms: number, step = 100) => {
      for (let t = 0; t < ms; t += step) {
        now += step;
        run();
      }
    },
    /** Time passes with no timer firing until its end: a hidden tab, a sleep, a long task. */
    jump: (ms: number) => {
      now += ms;
      run();
    },
    pending: () => timers.length,
  };
}

function watched(answer: () => boolean = () => true) {
  const k = clock();
  const seen: string[] = [];
  const l: Liveness = new Liveness(
    {
      ping: () => {
        seen.push('ping');
        if (answer()) l.pong();
      },
      quiet: (on) => seen.push(on ? 'quiet' : 'answers'),
      dead: () => seen.push('dead'),
    },
    k.c,
  );
  return { ...k, l, seen };
}

describe('Liveness', () => {
  it('the numbers: a ping every 5 s, and two unanswered in a row is silence', () => {
    expect(PING_EVERY_MS).toBe(5_000);
    expect(MISSES_MAX).toBe(2);
  });

  it('pings a frame that answers every 5 s, the first a round after the start, and says nothing', () => {
    const w = watched();
    w.l.start();
    w.pass(4_900);
    expect(w.seen).toEqual([]);
    w.pass(100);
    expect(w.seen).toEqual(['ping']);
    w.pass(60_000);
    expect(w.seen).toEqual(Array(13).fill('ping'));
  });

  it('one ping unanswered for 5 s: quiet; answered again: not quiet', () => {
    let answers = false;
    const w = watched(() => answers);
    w.l.start();
    w.pass(5_000);
    w.pass(4_900);
    expect(w.seen).toEqual(['ping']);
    w.pass(100);
    expect(w.seen).toEqual(['ping', 'quiet', 'ping']);
    // Late, but before the second round ends.
    w.pass(2_000);
    expect(w.l.pong()).toBe(true);
    expect(w.seen).toEqual(['ping', 'quiet', 'ping', 'answers']);
    answers = true;
    w.pass(60_000);
    expect(w.seen.filter((x) => x !== 'ping')).toEqual(['quiet', 'answers']);
  });

  it('two in a row unanswered: dead, 10 s after the first of them was sent, and then nothing more', () => {
    const w = watched(() => false);
    w.l.start();
    w.pass(5_000);
    expect(w.seen).toEqual(['ping']);
    w.pass(9_900);
    expect(w.seen).toEqual(['ping', 'quiet', 'ping']);
    w.pass(100);
    expect(w.seen).toEqual(['ping', 'quiet', 'ping', 'dead']);
    expect(w.l.running).toBe(false);
    w.pass(120_000);
    expect(w.seen).toEqual(['ping', 'quiet', 'ping', 'dead']);
    expect(w.pending()).toBe(0);
  });

  it('misses that are not in a row never add up', () => {
    let n = 0;
    const w = watched(() => ++n % 2 === 0);
    w.l.start();
    w.pass(120_000);
    expect(w.seen).not.toContain('dead');
    expect(w.seen.filter((x) => x === 'quiet').length).toBeGreaterThan(5);
  });

  it('[secure] an answer counts only for a ping that is waiting: answers sent ahead are not saved up', () => {
    const w = watched(() => false);
    w.l.start();
    for (let i = 0; i < 1000; i++) expect(w.l.pong()).toBe(false);
    w.pass(5_000);
    expect(w.l.pong()).toBe(true);
    for (let i = 0; i < 1000; i++) expect(w.l.pong()).toBe(false);
    w.pass(10_000);
    expect(w.seen).toEqual(['ping', 'ping', 'quiet', 'ping']);
    w.pass(5_000);
    expect(w.seen.at(-1)).toBe('dead');
  });

  it('stopped, it sends nothing and forgets its misses; started again, it counts from none', () => {
    const w = watched(() => false);
    w.l.start();
    w.pass(10_000);
    expect(w.seen).toEqual(['ping', 'quiet', 'ping']);
    w.l.stop();
    w.pass(300_000);
    expect(w.seen).toEqual(['ping', 'quiet', 'ping']);
    w.l.start();
    w.pass(5_000);
    expect(w.seen).toEqual(['ping', 'quiet', 'ping', 'ping']);
    w.pass(5_000);
    expect(w.seen.at(-2)).toBe('quiet');
    expect(w.seen).not.toContain('dead');
    w.pass(5_000);
    expect(w.seen.at(-1)).toBe('dead');
  });

  it('a round that ended late was not timed by a running clock: its silence is not a miss', () => {
    const w = watched(() => false);
    w.l.start();
    w.pass(5_000);
    // The page's timers were slowed, or the machine slept: a minute in one step, twice.
    w.jump(60_000);
    w.jump(60_000);
    expect(w.seen).toEqual(['ping', 'ping', 'ping']);
    // Timed properly again, the silence counts: two rounds, as from the start.
    w.pass(5_000);
    expect(w.seen).toEqual(['ping', 'ping', 'ping', 'quiet', 'ping']);
    w.pass(5_000);
    expect(w.seen.at(-1)).toBe('dead');
  });

  it('a round that ended only a little late still counts', () => {
    const w = watched(() => false);
    w.l.start();
    w.pass(5_000);
    w.jump(5_000 + HELD_MS);
    expect(w.seen).toEqual(['ping', 'quiet', 'ping']);
    w.jump(5_000 + HELD_MS + 1);
    expect(w.seen).toEqual(['ping', 'quiet', 'ping', 'ping']);
  });

  it('a miss before a late round and one after it are still two in a row', () => {
    const w = watched(() => false);
    w.l.start();
    w.pass(10_000);
    expect(w.seen).toEqual(['ping', 'quiet', 'ping']);
    w.jump(60_000);
    expect(w.seen).toEqual(['ping', 'quiet', 'ping', 'ping']);
    w.pass(5_000);
    expect(w.seen.at(-1)).toBe('dead');
  });
});
