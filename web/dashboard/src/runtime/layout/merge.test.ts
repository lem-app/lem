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

// The per-workspace merge (ADR-0015 §4.6, WB-09's named cases): what each
// device did survives where the rule says, what clashes ends in one place,
// and every merge of any edits gives a document the control plane takes.

import { describe, expect, it } from 'vitest';
import { L, apane, layoutOf, pid, randomEdit, randomLayout, rng, row, tpane, wid } from '@/test-layout';
import { checkRule, distinctPanes, encode, panesOf, split, type Layout } from './model';
import { mergeLayouts } from './merge';
import { migrate } from './migrate';
import { normalise } from './normalise';
import {
  closePane,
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
const passes = (l: Layout) => checkRule(encode(l)) === 0 && distinctPanes(l.panes);

describe('mergeLayouts (§4.6)', () => {
  it('A resizes workspace P while B moves pane X from P to Q and writes first: X in exactly one workspace, no banner', () => {
    const base = normal(row(L(1), L(2), L(3)), L(4));
    const a = ok(resizeSplit(base, wid(0), [], [6000, 2000, 2000]));
    const b = ok(movePane(base, pid(2), { workspace: wid(1) }));
    // B wrote first: stored is B's; A merges its resize into it.
    const m = mergeLayouts(base, a, b);
    expect(passes(m.layout)).toBe(true);
    const where = m.layout.workspaces.filter((w) => panesOf(w.root).includes(pid(2)));
    expect(where).toHaveLength(1);
    // The move saved first wins: X is in Q, as stored.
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

  it('two devices migrating one version-1 revision end with exactly one migration’s document', () => {
    const v1 = {
      v: 1 as const,
      tabs: [
        { id: 'tab_aaaaaaaa', machine_id: tpane(1).machine_id, kind: 'terminal' as const, ref: tpane(1).ref },
        { id: 'tab_bbbbbbbb', machine_id: tpane(2).machine_id, kind: 'terminal' as const, ref: tpane(2).ref },
      ],
      layout: 'split' as const,
      panes: ['tab_aaaaaaaa', 'tab_bbbbbbbb'] as [string, string],
      focus: 0 as const,
    };
    const one = migrate(v1).layout;
    const two = migrate(v1).layout;
    // The second device's write conflicts; it merges its migration (unchanged
    // since its base, the same migration) into the stored one.
    const m = mergeLayouts(one, two, one);
    expect(encode(m.layout)).toEqual(encode(one));
  });

  it('[secure] merges of random edits of one base on two sides always pass the checks (WB-09)', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      const base = randomLayout(r);
      let a = base;
      let b = base;
      const n = { next: 2000 };
      for (let i = 0, k = r.int(8); i < k; i++) a = randomEdit(r, a, n);
      for (let i = 0, k = r.int(8); i < k; i++) b = randomEdit(r, b, n);
      const m = mergeLayouts(base, a, b);
      expect(passes(m.layout), `seed ${seed}`).toBe(true);
      // Already normal: a second normalise changes nothing.
      expect(normalise(m.layout, b).layout).toBe(m.layout);
      // Nothing both sides kept is lost: a pane in base, a and b is still there.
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
