// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/**
 * What makes a run of the Lock page the same twice, for the records that same.test.ts compares and for a test
 * that something does not happen: Web Crypto works in parallel, and a busy machine ends its calls in another
 * order each time, and later than any wait.
 */

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';

let running = 0;
let moved = 0;
let last: Promise<unknown> = Promise.resolve();

const begun = () => {
  running++;
  moved++;
};
const ended = () => {
  running--;
  moved++;
};

/** From here on crypto calls run one at a time, in the order they were made, and quiet() knows of them. */
export function holdStill(): void {
  const { subtle } = crypto;
  const inTurn = new Proxy(subtle, {
    get(t, name) {
      const f: unknown = Reflect.get(t, name);
      if (typeof f !== 'function') return f;
      return (...args: unknown[]) => {
        begun();
        const p = last.then(() => Reflect.apply(f, t, args) as unknown);
        last = p.catch(() => {});
        return p.finally(ended);
      };
    },
  });
  Object.defineProperty(crypto, 'subtle', { configurable: true, value: inTurn });
  const { setTimeout, clearTimeout } = globalThis;
  const waiting = new Set<unknown>();
  const over = (timer: unknown) => {
    if (waiting.delete(timer)) ended();
  };
  // The fake Web Locks poll with it.
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    begun();
    const timer = setTimeout(() => {
      over(timer);
      fn();
    }, ms);
    waiting.add(timer);
    return timer;
  }) as typeof globalThis.setTimeout;
  globalThis.clearTimeout = (timer) => {
    over(timer);
    clearTimeout(timer);
  };
}

/** Something was added that quiet() cannot see: a request that is held. */
export const stirred = (): void => void moved++;

/** Until nothing runs any more: what has not happened by then does not happen. After holdStill(). */
export async function quiet(): Promise<void> {
  for (let calm = 0; calm < 3;) {
    const before = moved;
    await new Promise((r) => setImmediate(r));
    calm = running === 0 && moved === before ? calm + 1 : 0;
  }
}

/** Timers for a page that gives up an answer that is held back, once nothing else runs. */
export function givingUp(after: number) {
  const waiting = new Set<object>();
  return {
    set: (fn: () => void, ms: number): object | null => {
      if (ms !== after) return null;
      const timer = {};
      waiting.add(timer);
      void quiet().then(() => {
        if (waiting.delete(timer)) fn();
      });
      return timer;
    },
    clear: (timer: unknown): void => void waiting.delete(timer as object),
  };
}

/** The same numbers for the same seed, from 0 up to 1. */
export function dice(seed: number) {
  let a = seed;
  const roll = (): number => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(of: readonly T[]): T => of[Math.floor(roll() * of.length)] as T;
  return { roll, pick };
}

/** What happened, as lines. A key, an ID or a signature is random, and is written as the number of its first
 * showing. */
export class Told {
  readonly lines: string[] = [];
  private readonly numbers = new Map<string, string>();

  private number(random: string): string {
    const n = this.numbers.get(random) ?? `#${this.numbers.size + 1}`;
    this.numbers.set(random, n);
    return n;
  }

  private readonly plain = (_: string, v: unknown): unknown => {
    if (v instanceof Uint8Array) return this.number(encodeBase64Url(v));
    if (v instanceof Map) return Object.fromEntries(v);
    if (typeof v === 'string') return v.replace(/[A-Za-z0-9_-]{16,}/g, (s) => this.number(s));
    return v;
  };

  say(what: string, ...told: unknown[]): void {
    this.lines.push([what, ...told.map((t) => JSON.stringify(t, this.plain) ?? 'nothing')].join(' '));
  }
}
