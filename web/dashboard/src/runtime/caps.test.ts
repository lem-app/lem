// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { describe, expect, it } from 'vitest';
import { CAPS, IDLE_MS, RELAY_CAP, SPARED_MS, toSuspend, type LivePane } from './caps';

const MIN = 60_000;
// A clock the test sets: every time below is minutes after T0.
const T0 = 1_800_000_000_000;
const at = (min: number) => T0 + min * MIN;

// An away pane, last kept `min` minutes after T0. An app of the user's own unless said otherwise.
const pane = (id: string, min: number, over: Partial<LivePane> = {}): LivePane => ({
  id,
  kept: false,
  last: at(min),
  idles: false,
  relayed: false,
  ...over,
});
const kept = (id: string, over: Partial<LivePane> = {}): LivePane => pane(id, 0, { kept: true, ...over });
const many = (n: number, min: (i: number) => number, over: Partial<LivePane> = {}): LivePane[] =>
  Array.from({ length: n }, (_, i) => pane(`p${i}`, min(i), over));
const chosen = (m: Map<string, string>) => [...m].map(([id, why]) => `${id}:${why}`).sort();

describe('the numbers', () => {
  it('wide: soft 16, hard 20; phone: soft 6, hard 8; spared 10 minutes; idle 30 minutes', () => {
    expect(CAPS).toEqual({ wide: { soft: 16, hard: 20 }, phone: { soft: 6, hard: 8 } });
    expect(SPARED_MS).toBe(10 * MIN);
    expect(IDLE_MS).toBe(30 * MIN);
  });
});

describe('the soft cap', () => {
  it('at the cap nothing is suspended', () => {
    expect(
      toSuspend(
        many(16, (i) => i),
        at(100),
        CAPS.wide,
      ).size,
    ).toBe(0);
  });

  it('one over: the away pane kept longest ago goes, and only it', () => {
    const live = many(17, (i) => 17 - i);
    expect(chosen(toSuspend(live, at(100), CAPS.wide))).toEqual(['p16:cap']);
  });

  it('a pane kept in the last 10 minutes is spared, so 20 may be live', () => {
    const live = many(20, (i) => 91 + i * 0.1);
    expect(toSuspend(live, at(100), CAPS.wide).size).toBe(0);
  });

  it('spared to the millisecond: 10 minutes ago is no longer spared', () => {
    const live = [...many(16, () => 99), pane('edge', 90), pane('inside', 90.001)];
    expect(chosen(toSuspend(live, at(100), CAPS.wide))).toEqual(['edge:cap']);
  });

  it('only as many as bring it back to the cap', () => {
    const live = many(19, (i) => i);
    expect(chosen(toSuspend(live, at(100), CAPS.wide))).toEqual(['p0:cap', 'p1:cap', 'p2:cap']);
  });

  it('a pane on screen or in the workspace shown is never suspended for the cap, however old', () => {
    const live = [...many(16, () => 99), kept('old', { last: at(-1000) })];
    expect(toSuspend(live, at(100), CAPS.wide).size).toBe(0);
  });

  it('a clock set back spares everything rather than suspending it', () => {
    const live = many(18, (i) => 200 + i);
    expect(toSuspend(live, at(100), CAPS.wide).size).toBe(0);
  });
});

describe('the hard cap', () => {
  it('a 21st pane: the one kept longest ago goes, though it was kept a minute ago', () => {
    const live = [...many(20, (i) => 99 + i * 0.01), kept('new')];
    expect(chosen(toSuspend(live, at(100), CAPS.wide))).toEqual(['p0:cap']);
  });

  it('past it, down to the hard cap only: the spared stay spared from there', () => {
    const live = many(25, (i) => 99 + i * 0.01);
    expect(chosen(toSuspend(live, at(100), CAPS.wide))).toEqual(
      ['p0', 'p1', 'p2', 'p3', 'p4'].map((p) => `${p}:cap`),
    );
  });

  it('past it with old panes: down to the soft cap', () => {
    const live = many(25, (i) => i);
    expect(toSuspend(live, at(100), CAPS.wide).size).toBe(9);
  });

  it('a phone: 8 at most, 6 once the others are old', () => {
    const fresh = [...many(8, (i) => 99 + i * 0.01), kept('new')];
    expect(chosen(toSuspend(fresh, at(100), CAPS.phone))).toEqual(['p0:cap']);
    const old = [...many(8, (i) => i), kept('new')];
    expect(chosen(toSuspend(old, at(100), CAPS.phone))).toEqual(['p0:cap', 'p1:cap', 'p2:cap']);
  });

  it('kept panes alone never pass a hard cap: a workspace holds 8', () => {
    const live = Array.from({ length: 8 }, (_, i) => kept(`k${i}`));
    expect(toSuspend(live, at(100), CAPS.phone).size).toBe(0);
  });
});

describe('hysteresis', () => {
  it('under a cap nothing is asked to come back: the answer is only ever who to suspend', () => {
    // Twenty-one, then the one chosen is gone: the next look, and one after an hour's panes
    // were closed, choose nobody.
    const live = [...many(20, (i) => 99 + i * 0.01), kept('new')];
    const first = toSuspend(live, at(100), CAPS.wide);
    const left = live.filter((p) => !first.has(p.id));
    expect(toSuspend(left, at(100), CAPS.wide).size).toBe(0);
    expect(toSuspend(left.slice(0, 3), at(100), CAPS.wide).size).toBe(0);
  });

  it('going back and forth between two panes over the soft cap suspends neither', () => {
    const others = many(16, () => 0, { kept: false });
    let a = pane('a', 100);
    let b = kept('b');
    let now = 100;
    const all = new Set<string>();
    // Two of the others go at the first look, for the cap; no flip chooses either of the two.
    for (let i = 0; i < 40; i++) {
      now += 0.5;
      [a, b] = [
        { ...a, kept: i % 2 === 0, last: at(now) },
        { ...b, kept: i % 2 === 1, last: at(now) },
      ];
      for (const id of toSuspend([a, b, ...others.filter((o) => !all.has(o.id))], at(now), CAPS.wide).keys())
        all.add(id);
    }
    expect(all.has('a') || all.has('b')).toBe(false);
  });
});

describe('idle', () => {
  it('a terminal or a shared app away for 30 minutes is suspended, under any cap', () => {
    const live = [pane('term', 70, { idles: true }), pane('fresh', 71, { idles: true }), kept('shown')];
    expect(chosen(toSuspend(live, at(100), CAPS.wide))).toEqual(['term:idle']);
  });

  it("the user's own app never is", () => {
    expect(toSuspend([pane('own', -10_000)], at(100), CAPS.wide).size).toBe(0);
  });

  it('a pane on screen or in the workspace shown is never idle', () => {
    const live = [kept('shown', { idles: true, last: at(-10_000) })];
    expect(toSuspend(live, at(100), CAPS.wide).size).toBe(0);
  });

  it('counted by the clock on the wall: one look after an hour finds it, with no look in between', () => {
    const live = [pane('term', 100, { idles: true })];
    expect(toSuspend(live, at(129.99), CAPS.wide).size).toBe(0);
    expect(chosen(toSuspend(live, at(160), CAPS.wide))).toEqual(['term:idle']);
  });

  it('the idle ones go first and count towards the cap', () => {
    const live = [...many(16, (i) => 95 + i * 0.01), pane('idle', 0, { idles: true })];
    expect(chosen(toSuspend(live, at(100), CAPS.wide))).toEqual(['idle:idle']);
  });
});

describe('the relay', () => {
  const relayed = (n: number, min: (i: number) => number) => many(n, min, { relayed: true });

  it('as many relayed panes as the relay holds are left alone', () => {
    expect(
      toSuspend(
        relayed(RELAY_CAP, (i) => 99 + i * 0.01),
        at(100),
        CAPS.wide,
      ).size,
    ).toBe(0);
  });

  it('one more: the relayed pane kept longest ago gives its place up, whatever else is older', () => {
    const live = [
      pane('direct', 0),
      ...relayed(RELAY_CAP, (i) => 99 + i * 0.01),
      kept('asks', { relayed: true }),
    ];
    expect(chosen(toSuspend(live, at(100), CAPS.wide, 'asks'))).toEqual(['p0:relay']);
  });

  it('nothing away to give a place up: the pane that asks is the one refused', () => {
    const live = [
      ...Array.from({ length: RELAY_CAP }, (_, i) => kept(`k${i}`, { relayed: true })),
      kept('asks', { relayed: true }),
    ];
    expect(chosen(toSuspend(live, at(100), CAPS.wide, 'asks'))).toEqual(['asks:relay']);
  });

  it('a pane that asks from away is itself the first to go when it was kept longest ago', () => {
    const live = [...relayed(RELAY_CAP, (i) => 99 + i * 0.01), pane('asks', 1, { relayed: true })];
    expect(chosen(toSuspend(live, at(100), CAPS.wide, 'asks'))).toEqual(['asks:relay']);
  });

  it('panes on a direct path are not counted', () => {
    const live = [...many(12, (i) => 99 + i * 0.01), ...relayed(RELAY_CAP, (i) => 99 + i * 0.01)].map(
      (p, i) => ({ ...p, id: `q${i}` }),
    );
    expect(toSuspend(live, at(100), CAPS.wide).size).toBe(0);
  });
});
