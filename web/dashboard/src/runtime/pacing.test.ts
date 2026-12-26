// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUCKET,
  Pacer,
  REFILL_MS,
  REFILLS_PER_MIN,
  RESOURCE_STARTS,
  LEFT_FOR_PANES,
  LOADING_AT_ONCE,
  RESOURCE_WINDOW_MS,
  START_GAP_MS,
  StartQueue,
  UNSEEN_HOLD_MS,
  type Turn,
} from './pacing';
import { LIST_MIN_MS, LIST_PER_MIN, LIST_PER_TERMINAL, LIST_TERMINAL_MS } from './list-permits';
import { RECONNECT_LIMIT, RECONNECT_WINDOW_MS } from './reconnect';

// The control plane's limits, as its code has them: permits per user per minute
// (connectsPerUserPerMin), connections per resource per ReconnectWindow (ConnectsPerResource), and
// relay credentials per user per MintWindow (MintsPerUser). A change there must be made here too.
const CP_PERMITS_PER_MIN = 30;
const CP_PER_RESOURCE = 12;
const CP_RESOURCE_WINDOW_MS = 5 * 60 * 1000;
const CP_MINTS = 90;
const CP_MINT_WINDOW_MS = 10 * 60 * 1000;

const on = () => true;
const off = () => false;

// Every start the pacer allows from `from` to `until`, taken the moment it is allowed.
function run(p: Pacer, from: number, until: number): { at: number; resource: string }[] {
  const out: { at: number; resource: string }[] = [];
  let t = from;
  for (;;) {
    const w = p.take(t);
    if (w !== null) {
      out.push({ at: t, resource: w.resource });
      continue;
    }
    const wake = p.wakeIn(t);
    if (wake === null || t + wake > until) return out;
    t += wake;
  }
}

function most(times: number[], windowMs: number): number {
  let max = 0;
  for (let i = 0, j = 0; i < times.length; i++) {
    while ((times[i] ?? 0) - (times[j] ?? 0) >= windowMs) j++;
    max = Math.max(max, i - j + 1);
  }
  return max;
}

describe('Pacer', () => {
  it('a charge takes a token and the gap, as a start does: the starts after it wait for what it took', () => {
    const p = new Pacer();
    p.charge(1_000);
    p.add('a', on);
    expect(p.take(1_000), 'inside the gap after the charge').toBeNull();
    expect(p.take(1_000 + START_GAP_MS)?.resource).toBe('a');
    // The bucket is one short for it.
    for (let i = 0; i < BUCKET; i++) p.add(`r${i}`, on);
    expect(run(p, 2_000, 2_000 + (BUCKET - 3) * START_GAP_MS)).toHaveLength(BUCKET - 2);
    expect(p.wakeIn(2_000 + (BUCKET - 3) * START_GAP_MS)).toBeGreaterThan(START_GAP_MS);
  });

  it('charges past an empty bucket are made up before the next start, a refill each', () => {
    const p = new Pacer();
    for (let i = 0; i < BUCKET; i++) p.add(`r${i}`, on);
    const emptied = run(p, 0, 60_000).at(-1)?.at ?? 0;
    p.charge(emptied);
    p.charge(emptied);
    const w = p.add('late', on);
    // The bucket counts its refills from the first start, at 0.
    expect(p.etas(emptied).get(w)).toBe(3 * REFILL_MS - emptied);
    expect(run(p, emptied, 3 * REFILL_MS - 1)).toEqual([]);
    expect(run(p, emptied, 3 * REFILL_MS).map((s) => s.resource)).toEqual(['late']);
  });

  it('a charge is no start of a resource: a pane that falls back to the relay at every connect still has its starts in 5 minutes', () => {
    const p = new Pacer();
    const starts: number[] = [];
    let t = 0;
    for (let i = 0; i < RESOURCE_STARTS; i++) {
      p.add('one', on);
      while (p.take(t) === null) t += START_GAP_MS;
      starts.push(t);
      // Its second permit request, for the relay.
      p.charge(t + 100);
      t += 20_000;
    }
    expect(starts.at(-1), 'a start waited out the 5-minute window').toBeLessThan(RESOURCE_WINDOW_MS);
    // The next is the one that waits.
    const w = p.add('one', on);
    expect((p.etas(t).get(w) ?? 0) + t).toBe((starts[0] ?? 0) + RESOURCE_WINDOW_MS);
  });

  it('a charge given back costs nothing, and the next start waits a refill as after any refusal', () => {
    const p = new Pacer();
    for (let i = 0; i < BUCKET; i++) p.add(`r${i}`, on);
    const emptied = run(p, 0, 60_000).at(-1)?.at ?? 0;
    p.charge(emptied);
    p.uncharge(emptied);
    const w = p.add('late', on);
    // One refill for the empty bucket, counted from 0; the refusal's hold ends later.
    expect(p.etas(emptied).get(w)).toBe(REFILL_MS);
  });

  it('starts one every 500 ms until the bucket of 16 is empty, then 7 a minute', () => {
    const p = new Pacer();
    for (let i = 0; i < 20; i++) p.add(`r${i}`, on);
    const at = run(p, 1_000, 120_000).map((s) => s.at - 1_000);
    expect(at.slice(0, BUCKET)).toEqual(Array.from({ length: BUCKET }, (_, i) => i * START_GAP_MS));
    expect(at.slice(BUCKET)).toEqual([1, 2, 3, 4].map((n) => n * REFILL_MS));
    expect(p.size).toBe(0);
  });

  it('an unused bucket fills to 16 and no further', () => {
    const p = new Pacer();
    for (let i = 0; i < BUCKET; i++) p.add(`a${i}`, on);
    expect(run(p, 0, 60_000)).toHaveLength(BUCKET);
    for (let i = 0; i < 40; i++) p.add(`b${i}`, on);
    const later = 24 * 60 * 60 * 1000;
    expect(run(p, later, later + REFILL_MS - 1)).toHaveLength(BUCKET);
  });

  it('a start that asked for nothing is given back, and holds nobody up', () => {
    const p = new Pacer();
    for (let i = 0; i < BUCKET; i++) p.add(`a${i}`, on);
    const last = run(p, 0, 60_000).at(-1)?.at ?? 0;
    p.add('b', on);
    expect(p.wakeIn(last)).toBeGreaterThan(START_GAP_MS);
    p.unused('a0', last);
    expect(p.wakeIn(last)).toBe(START_GAP_MS);
  });

  it('whatever is asked of it, it stays under the limits of the control plane', () => {
    const p = new Pacer();
    // Far more demand than supply, for an hour: 50 panes, each opened again as soon as it starts.
    for (let i = 0; i < 50; i++) p.add(`r${i}`, on, i % 5 === 0);
    const starts: { at: number; resource: string }[] = [];
    let t = 0;
    while (t < 60 * 60 * 1000) {
      const w = p.take(t);
      if (w !== null) {
        starts.push({ at: t, resource: w.resource });
        p.add(w.resource, on, w.unseen);
        continue;
      }
      t += p.wakeIn(t) ?? 1;
    }
    const times = starts.map((s) => s.at);
    expect(starts.length).toBeGreaterThan(REFILLS_PER_MIN * 59);
    expect(most(times, 60_000)).toBeLessThanOrEqual(BUCKET + REFILLS_PER_MIN);
    expect(most(times, 60_000)).toBeLessThanOrEqual(CP_PERMITS_PER_MIN);
    // Every permit may carry a relay credential.
    expect(most(times, CP_MINT_WINDOW_MS)).toBeLessThanOrEqual(CP_MINTS);
    // A resource's reconnects do not pass here; they have their own count, and both must fit.
    expect(RESOURCE_WINDOW_MS).toBeGreaterThanOrEqual(CP_RESOURCE_WINDOW_MS);
    expect(RECONNECT_WINDOW_MS).toBeGreaterThanOrEqual(CP_RESOURCE_WINDOW_MS);
    expect(RESOURCE_STARTS + RECONNECT_LIMIT).toBeLessThanOrEqual(CP_PER_RESOURCE);
    // So have the lists of all this browser's pages, which fit beside a page's panes.
    expect(LIST_TERMINAL_MS).toBeGreaterThanOrEqual(CP_RESOURCE_WINDOW_MS);
    expect(RESOURCE_STARTS + RECONNECT_LIMIT + LIST_PER_TERMINAL).toBeLessThanOrEqual(CP_PER_RESOURCE);
    expect(LIST_MIN_MS).toBeGreaterThanOrEqual(60_000);
    expect(BUCKET + REFILLS_PER_MIN + LIST_PER_MIN).toBeLessThan(CP_PERMITS_PER_MIN);
  });

  it('one resource starts so many times in 5 minutes; the next waits, and holds no other up', () => {
    const p = new Pacer();
    const starts: number[] = [];
    let t = 0;
    for (let i = 0; i < RESOURCE_STARTS; i++) {
      p.add('same', on);
      t += p.wakeIn(t) ?? 0;
      expect(p.take(t)?.resource).toBe('same');
      starts.push(t);
    }
    const last = p.add('same', on);
    p.add('other', off);
    expect(p.etas(t).get(last)).toBe((starts[0] ?? 0) + RESOURCE_WINDOW_MS - t);
    t += START_GAP_MS;
    expect(p.take(t)?.resource).toBe('other');
    expect(p.take((starts[0] ?? 0) + RESOURCE_WINDOW_MS - 1)).toBeNull();
    expect(p.take((starts[0] ?? 0) + RESOURCE_WINDOW_MS)).toBe(last);
  });

  it('panes on screen go first, each kind in the order it came, as the screen is when the turn comes', () => {
    const p = new Pacer();
    const screen = new Set(['c', 'd']);
    for (const r of ['a', 'b', 'c', 'd', 'e']) p.add(r, () => screen.has(r));
    expect(p.take(0)?.resource).toBe('c');
    // The person moves to another workspace before the next turn.
    screen.clear();
    screen.add('e');
    expect(p.take(START_GAP_MS)?.resource).toBe('e');
    expect(run(p, 2 * START_GAP_MS, 60_000).map((s) => s.resource)).toEqual(['a', 'b', 'd']);
  });

  it('tells each waiter how long it has left', () => {
    const p = new Pacer();
    const ws = Array.from({ length: BUCKET + 2 }, (_, i) => p.add(`r${i}`, i === BUCKET + 1 ? on : off));
    const etas = p.etas(0);
    const eta = (i: number) => {
      const w = ws[i];
      if (w === undefined) throw new Error(`no waiter ${i}`);
      return etas.get(w);
    };
    // The one on screen is first; the rest follow in order.
    expect(eta(BUCKET + 1)).toBe(0);
    expect(eta(0)).toBe(START_GAP_MS);
    expect(eta(BUCKET - 1)).toBe(REFILL_MS);
    expect(eta(BUCKET)).toBe(2 * REFILL_MS);
    // Asking changes nothing.
    expect(p.size).toBe(BUCKET + 2);
    expect(p.take(0)).toBe(ws[BUCKET + 1]);
  });

  it('a start handed back costs nothing, and the next waits a refill', () => {
    const p = new Pacer();
    for (let i = 0; i < BUCKET; i++) p.add(`r${i}`, on);
    const t = run(p, 0, 60_000).at(-1)?.at ?? 0;
    // The bucket is empty and r0 has one start on its count.
    p.refund('r0', t);
    for (let i = 0; i < RESOURCE_STARTS; i++) p.add('r0', on);
    const again = run(p, t, t + 120_000);
    expect(again[0]?.at).toBe(t + REFILL_MS);
    // As many more inside the five minutes: the refunded one is off r0's count. The token came back
    // too: the second follows the first at the gap, not a refill later.
    expect(again).toHaveLength(RESOURCE_STARTS);
    expect(again[1]?.at).toBe(t + REFILL_MS + START_GAP_MS);
  });
});

describe('a connection nobody sees', () => {
  it('starts after every pane that waits, and leaves the next pane no gap to wait', () => {
    const p = new Pacer();
    p.add('list', off, true);
    p.add('later', off);
    p.add('first', on);
    expect(run(p, 0, 60_000).map((s) => s.resource)).toEqual(['first', 'later', 'list']);
    const t = 60_000;
    p.add('list', off, true);
    expect(p.take(t)?.resource).toBe('list');
    p.add('pane', on);
    expect(p.take(t)?.resource).toBe('pane');
  });

  it('leaves panes the starts they may need, and counts nothing against a pane of the same terminal', () => {
    const p = new Pacer();
    for (let i = 0; i < BUCKET; i++) p.add('t', off, true);
    expect(run(p, 0, REFILL_MS - 1)).toHaveLength(BUCKET - LEFT_FOR_PANES);
    p.clear();
    for (let i = 0; i < LEFT_FOR_PANES; i++) p.add(i < RESOURCE_STARTS ? 't' : 'other', on);
    expect(run(p, REFILL_MS - 1, REFILL_MS + LEFT_FOR_PANES * START_GAP_MS)).toHaveLength(LEFT_FOR_PANES);
  });

  // Planted: the control plane refuses it as a pane opens.
  it('turned away, it waits by itself: a pane starts at once', () => {
    const p = new Pacer();
    p.add('t', off, true);
    p.take(0);
    p.refund('t', 100, true);
    const again = p.add('t', off, true);
    p.add('t', on);
    expect(p.take(100)?.unseen).toBe(false);
    expect(p.etas(100).get(again)).toBe(UNSEEN_HOLD_MS);
    // A pane turned away holds it up too.
    p.refund('t', 100 + UNSEEN_HOLD_MS);
    expect(p.etas(100 + UNSEEN_HOLD_MS).get(again)).toBe(REFILL_MS);
  });
});

describe('StartQueue', () => {
  afterEach(() => vi.useRealTimers());

  const settle = async (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it('grants in turn on its own timer and says the seconds left as they change', async () => {
    vi.useFakeTimers();
    const q = new StartQueue(new AbortController().signal);
    const order: string[] = [];
    const said: number[] = [];
    for (let i = 0; i < BUCKET + 1; i++) {
      const turn = q.enter(`r${i}`, on, (s) => {
        if (i === BUCKET) said.push(s);
      });
      void turn.granted.then((ok) => ok && order.push(`r${i}`));
    }
    const first = Math.ceil(REFILL_MS / 1000);
    await settle(0);
    expect(order).toEqual(['r0']);
    expect(said).toEqual([first]);
    await settle(REFILL_MS - 1);
    expect(order).toHaveLength(BUCKET);
    await settle(1);
    expect(order).toHaveLength(BUCKET + 1);
    // Counted down a second at a time, to 1 and never 0.
    expect(said).toEqual(Array.from({ length: first }, (_, i) => first - i));
  });

  it('a wait under a second is never said; a longer one is said to the end, below a second too', async () => {
    vi.useFakeTimers();
    const q = new StartQueue(new AbortController().signal);
    const said: number[][] = [[], [], [], []];
    for (const [i, to] of said.entries()) q.enter(`r${i}`, on, (s) => to.push(s));
    await settle(3 * START_GAP_MS);
    // 0 and 500 ms: nothing. 1000 ms: said. 1500 ms: said, and still at 500 ms left.
    expect(said).toEqual([[], [], [1], [2, 1]]);
  });

  it('the wall clock set back holds nobody: the pace is counted on a clock that only goes forward', async () => {
    vi.useFakeTimers();
    const q = new StartQueue(new AbortController().signal);
    q.enter('a', on, () => {});
    const b = q.enter('b', on, () => {});
    vi.setSystemTime(Date.now() - 60 * 60 * 1000);
    let granted = false;
    void b.granted.then((ok) => (granted = ok));
    await settle(START_GAP_MS);
    expect(granted).toBe(true);
  });

  it('one that leaves is told so, and its place costs nothing', async () => {
    vi.useFakeTimers();
    const q = new StartQueue(new AbortController().signal);
    q.enter('a', on, () => {});
    const b = q.enter('b', on, () => {});
    const c = q.enter('c', on, () => {});
    b.leave();
    expect(await b.granted).toBe(false);
    await settle(START_GAP_MS);
    expect(await c.granted).toBe(true);
  });

  it('a few frames load at once, of many two at a time: a pane on screen first, and none after sign-out', async () => {
    const page = new AbortController();
    const q = new StartQueue(page.signal);
    const order: string[] = [];
    const load = (r: string, shown: () => boolean) => {
      const turn = q.load(shown);
      void turn.granted.then((ok) => order.push(ok ? r : `no ${r}`));
      return turn;
    };
    const next = async (done: Turn[]) => {
      for (const t of done) t.leave();
      await Promise.resolve();
      return order.splice(0);
    };
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((r) => load(r, on)) as [Turn, Turn, Turn, Turn];
    load('hidden', off);
    const shown = load('shown', on);
    for (const r of ['1', '2', '3', '4']) load(r, off);
    expect(await next([])).toEqual(['a', 'b', 'c', 'd']);
    // Two still load; one that leaves twice gives one place.
    expect(await next([a, b, b])).toEqual([]);
    expect(await next([c])).toEqual(['shown']);
    expect(await next([d])).toEqual(['hidden']);
    expect(await next([shown])).toEqual(['1']);
    page.abort();
    load('later', on);
    expect(await next([])).toEqual(['no 2', 'no 3', 'no 4', 'no later']);
  });

  it("a frame nobody sees loads once no pane's does, and takes no pane's place", async () => {
    const page = new AbortController();
    const q = new StartQueue(page.signal);
    const order: string[] = [];
    const load = (r: string, from: Pick<StartQueue, 'load'>) => {
      const turn = from.load(on);
      void turn.granted.then((ok) => order.push(ok ? r : `no ${r}`));
      return turn;
    };
    const next = async (done: Turn[]) => {
      for (const t of done) t.leave();
      await Promise.resolve();
      return order.splice(0);
    };
    for (let i = 0; i < LOADING_AT_ONCE; i++) load('list', q.unseen);
    expect(await next([])).toEqual(Array.from({ length: LOADING_AT_ONCE }, () => 'list'));
    const pane = load('pane', q);
    load('waits', q.unseen).leave();
    load('last', q.unseen);
    expect(await next([])).toEqual(['pane', 'no waits']);
    expect(await next([pane])).toEqual([]);
    page.abort();
    expect(await next([])).toEqual(['no last']);
  });

  it('sign-out empties the queue and refuses new entries: nothing is granted afterwards', async () => {
    vi.useFakeTimers();
    const signedIn = new AbortController();
    const q = new StartQueue(signedIn.signal);
    const results: boolean[] = [];
    void q.enter('a', on, () => {}).granted.then((ok) => results.push(ok));
    for (const r of ['b', 'c']) void q.enter(r, on, () => {}).granted.then((ok) => results.push(ok));
    await settle(0);
    expect(results).toEqual([true]);
    signedIn.abort();
    void q.enter('d', on, () => {}).granted.then((ok) => results.push(ok));
    await settle(10 * 60 * 1000);
    expect(results).toEqual([true, false, false, false]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
