// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { describe, expect, it } from 'vitest';
import { L, apane, layoutOf, pid, randomEdit, randomLayout, rng, row, tpane, wid } from '@/test-layout';
import { checkRule, encode, panesOf, split, type Layout } from './model';
import { mergeLayouts } from './merge';
import { normalise } from './normalise';
import {
  bringPane,
  closePane,
  closePaneIn,
  closeWorkspace,
  movePane,
  openPane,
  renameWorkspace,
  resizeSplit,
  type Edit,
} from './ops';

const normal = (...a: Parameters<typeof layoutOf>): Layout => normalise(layoutOf(...a)).layout;
const ok = (e: Edit): Layout => {
  if (!e.ok) throw new Error(`refused: ${e.why}`);
  return e.layout;
};
const shape = (l: Layout) => l.workspaces.map((w) => panesOf(w.root));
const passes = (l: Layout) => checkRule(encode(l)) === 0;

describe('mergeLayouts', () => {
  it('A resizes workspace P while B moves pane X from P to Q and writes first: X in exactly one workspace, no banner', () => {
    const base = normal(row(L(1), L(2), L(3)), L(4));
    const a = ok(resizeSplit(base, wid(0), [], [6000, 2000, 2000]));
    const b = ok(movePane(base, pid(2), { workspace: wid(1) }));
    // B wrote first, so B's is the stored side.
    const m = mergeLayouts(base, a, b);
    expect(passes(m.layout)).toBe(true);
    const where = m.layout.workspaces.filter((w) => panesOf(w.root).includes(pid(2)));
    expect(where).toHaveLength(1);
    expect(where[0]?.id).toBe(wid(1));
    // A's resize of P stands (its tree is A's, less X).
    expect(shape(m.layout)[0]).toEqual([pid(1), pid(3)]);
    expect(m.closed).toBe(0);
  });

  it('stored 48 panes plus 3 opened here: 50, one closed and counted', () => {
    const base = normal(
      ...Array.from({ length: 6 }, (_, w) =>
        split(
          'row',
          Array.from({ length: Math.min(8, 45 - w * 8) }, (_, i) => L(w * 8 + i)),
        ),
      ),
    );
    expect(base.panes).toHaveLength(45);
    const opened = (from: Layout, ns: number[]): Layout =>
      ns.reduce((l, n) => {
        const o = openPane(l, tpane(n), l.workspaces[0]?.id ?? '', wid(n));
        if (!o.ok) throw new Error(o.why);
        return o.layout;
      }, from);
    const stored = opened(base, [100, 101, 102]);
    const here = opened(base, [200, 201, 202]);
    const m = mergeLayouts(base, here, stored);
    expect(m.layout.panes).toHaveLength(50);
    expect(m.closed).toBe(1);
    expect(m.layout.panes.map((p) => p.id)).toEqual(expect.arrayContaining([pid(100), pid(101), pid(102)]));
    expect(passes(m.layout)).toBe(true);
  });

  it('a workspace closed here and changed there is kept, with the panes closed here still closed', () => {
    const base = normal(row(L(1), L(2)), L(3));
    const here = ok(closeWorkspace(base, wid(0)));
    const there = ok(renameWorkspace(base, wid(0), 'build'));
    const m = mergeLayouts(base, here, there);
    expect(m.layout.workspaces.map((w) => w.name ?? null)).toEqual(['build', null]);
    // The panes closed with it here stay closed: it is kept holding the empty pane.
    expect(m.layout.panes.map((p) => p.id)).toEqual([pid(3)]);
    expect(shape(m.layout)).toEqual([[], [pid(3)]]);
    expect(passes(m.layout)).toBe(true);
  });

  it('a workspace closed here, unchanged there, is gone; one closed there, unchanged here, is gone', () => {
    const base = normal(L(1), L(2), L(3));
    const here = ok(closeWorkspace(base, wid(1)));
    const there = ok(closeWorkspace(base, wid(2)));
    expect(shape(mergeLayouts(base, here, there).layout)).toEqual([[pid(1)]]);
  });

  it('one terminal opened on two devices before syncing: one pane', () => {
    const base = normal(L(1));
    const a = openPane(base, tpane(7), wid(0), wid(70));
    const b = openPane(base, { ...tpane(7), id: pid(8) }, wid(0), wid(80));
    if (!a.ok || !b.ok) throw new Error('refused');
    const m = mergeLayouts(base, a.layout, b.layout);
    expect(m.layout.panes.filter((p) => p.ref === tpane(7).ref)).toHaveLength(1);
    // Stored (b's) is kept.
    expect(m.layout.panes.map((p) => p.id)).toContain(pid(8));
    expect(passes(m.layout)).toBe(true);
  });

  it('panes opened here go after the one they follow here; new workspaces after the one they followed', () => {
    const base = normal(L(1), L(2));
    const here = openPane(base, apane(5), wid(0), wid(50));
    if (!here.ok) throw new Error(here.why);
    const there = ok(closePane(base, pid(2)));
    const m = mergeLayouts(base, here.layout, there);
    expect(m.layout.workspaces.map((w) => w.id)).toEqual([wid(0), wid(50)]);
    expect(m.layout.panes.map((p) => p.id)).toEqual([pid(1), pid(5)]);
  });

  it('a pane brought to another workspace here stands beside a resize of the one it left there', () => {
    const base = normal(row(L(1), L(2)), row(L(3), L(null)));
    const here = ok(bringPane(base, pid(2), wid(1)));
    const there = ok(resizeSplit(base, wid(0), [], [7000, 3000]));
    const m = mergeLayouts(base, here, there).layout;
    expect(m.workspaces).toEqual([there.workspaces[0], here.workspaces[1]]);
    expect(m.panes.find((p) => p.id === pid(2))?.homes).toEqual([wid(1), wid(0)]);
  });

  it('a pane brought to a workspace on each of two devices is live once, where the later write has it', () => {
    const base = normal(row(L(1), L(2)), row(L(3), L(null)), row(L(4), L(null)));
    const here = ok(bringPane(base, pid(2), wid(1)));
    const there = ok(bringPane(base, pid(2), wid(2)));
    const m = mergeLayouts(base, here, there).layout;
    expect(m.panes.find((p) => p.id === pid(2))?.homes).toEqual([wid(1), wid(2), wid(0)]);
    expect(passes(m)).toBe(true);
  });

  it('a pane closed where it is away here, and brought to another workspace there, is live there', () => {
    const base = ok(
      bringPane(normal(row(L(1), L(2)), row(L(3), L(null)), row(L(4), L(null))), pid(2), wid(1)),
    );
    const here = ok(closePaneIn(base, pid(2), wid(0)));
    const there = ok(bringPane(base, pid(2), wid(2)));
    const m = mergeLayouts(base, here, there).layout;
    expect(m.panes.find((p) => p.id === pid(2))?.homes).toEqual([wid(2), wid(1)]);
    expect(passes(m)).toBe(true);
  });

  it('a leaf closed on one device stays closed when another brings the pane elsewhere', () => {
    const base = ok(bringPane(normal(row(L(1), L(2)), row(L(3), L(null))), pid(2), wid(1)));
    const here = ok(bringPane(base, pid(2), wid(0)));
    const there = ok(closePaneIn(base, pid(2), wid(1)));
    const m = mergeLayouts(base, here, there).layout;
    expect(shape(m)).toEqual([[pid(1), pid(2)], [pid(3)]]);
    expect(m.panes.find((p) => p.id === pid(2))?.homes).toBeUndefined();
  });

  it('merges of random edits of one base on two sides always pass the checks', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      const n = { next: 2000 };
      let base = randomLayout(r);
      for (let i = 0, k = r.int(8); i < k; i++) base = randomEdit(r, base, n);
      let a = base;
      let b = base;
      for (let i = 0, k = r.int(8); i < k; i++) a = randomEdit(r, a, n);
      for (let i = 0, k = r.int(8); i < k; i++) b = randomEdit(r, b, n);
      const m = mergeLayouts(base, a, b);
      expect(passes(m.layout), `seed ${seed}`).toBe(true);
      // Already normal: a second normalise changes nothing.
      expect(normalise(m.layout, b).layout).toBe(m.layout);
      const kept = base.panes.filter(
        (p) => a.panes.some((x) => x.id === p.id) && b.panes.some((x) => x.id === p.id),
      );
      for (const p of kept)
        expect(
          m.layout.panes.map((x) => x.id),
          `seed ${seed}`,
        ).toContain(p.id);
    }
  });
});
