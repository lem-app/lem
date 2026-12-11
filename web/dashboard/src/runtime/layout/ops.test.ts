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

// The model's edits (ADR-0015 §3.5, §4.7, §4.8) for step 3's controls: each
// does what it says, refuses what the caps refuse, and leaves a document the
// control plane takes; random sequences of them never reach the refused-write
// banner (WB-09, WB-12).

import { describe, expect, it } from 'vitest';
import {
  L,
  apane,
  layoutOf,
  pid,
  randomEdit,
  randomLayout,
  rng,
  row,
  shareId,
  tpane,
  wid,
} from '@/test-layout';
import { checkRule, distinctPanes, encode, leaf, leaves, panesOf, split, type Layout } from './model';
import { normalise } from './normalise';
import {
  canSplit,
  closeEmpty,
  closePane,
  closeWorkspace,
  createWorkspace,
  duplicatePane,
  evenSizes,
  fillEmpty,
  insertPane,
  moveBeside,
  movePane,
  moveToEdge,
  moveWorkspace,
  openPane,
  parentOf,
  renameWorkspace,
  replacePane,
  resizeSplit,
  splitPane,
  swapLeaves,
  swapPanes,
  type Edit,
} from './ops';

/** layoutOf, normalised: what an edit starts from. */
const normal = (...a: Parameters<typeof layoutOf>): Layout => normalise(layoutOf(...a)).layout;
const ok = (e: Edit): Layout => {
  if (!e.ok) throw new Error(`refused: ${e.why}`);
  return e.layout;
};
const passes = (l: Layout) => checkRule(encode(l)) === 0 && distinctPanes(l.panes);
const shape = (l: Layout) => l.workspaces.map((w) => panesOf(w.root));

describe('workspaces: create, rename, close, reorder', () => {
  it('creates after the one named, holding the empty pane; the 21st is refused', () => {
    let l = layoutOf(L(1), L(2));
    l = ok(createWorkspace(l, wid(9), wid(0)));
    expect(l.workspaces.map((w) => w.id)).toEqual([wid(0), wid(9), wid(1)]);
    expect(l.workspaces[1]?.root).toEqual(leaf(null));
    for (let i = 10; l.workspaces.length < 20; i++) l = ok(createWorkspace(l, wid(i), null));
    expect(createWorkspace(l, wid(99), null)).toEqual({ ok: false, why: 'workspaces' });
    expect(passes(l)).toBe(true);
  });

  it('renames within 32 bytes of text; empty names it after its panes again', () => {
    const l = layoutOf(L(1));
    expect(ok(renameWorkspace(l, wid(0), 'build')).workspaces[0]?.name).toBe('build');
    expect(ok(renameWorkspace(l, wid(0), '日本語の名前です')).workspaces[0]?.name).toBe('日本語の名前です');
    expect(renameWorkspace(l, wid(0), '日本語の名前ですね。は')).toEqual({ ok: false, why: 'name' });
    expect(renameWorkspace(l, wid(0), 'a‮b')).toEqual({ ok: false, why: 'name' });
    expect(renameWorkspace(l, wid(0), 'a\u0007')).toEqual({ ok: false, why: 'name' });
    const named = ok(renameWorkspace(l, wid(0), 'build'));
    expect(ok(renameWorkspace(named, wid(0), '')).workspaces[0]).toEqual({ id: wid(0), root: leaf(pid(1)) });
  });

  it('closes a workspace and its panes; the only one keeps the empty pane', () => {
    const l = layoutOf(row(L(1), L(2)), L(3));
    const out = ok(closeWorkspace(l, wid(0)));
    expect(shape(out)).toEqual([[pid(3)]]);
    expect(out.panes.map((p) => p.id)).toEqual([pid(3)]);
    const last = ok(closeWorkspace(out, wid(1)));
    expect(last.workspaces).toEqual([{ id: wid(1), root: leaf(null) }]);
    expect(last.panes).toEqual([]);
  });

  it('reorders', () => {
    const l = layoutOf(L(1), L(2), L(3));
    expect(ok(moveWorkspace(l, wid(2), 0)).workspaces.map((w) => w.id)).toEqual([wid(2), wid(0), wid(1)]);
  });
});

describe('panes: open, duplicate, split, close, move, swap, resize', () => {
  it('opening shows a resource’s pane if it has one: one terminal, one shared app by resource, one share', () => {
    const l = layoutOf(L(1), L(2));
    l.panes = [tpane(1), apane(2, 7, 1, { share_id: shareId(1) })];
    const again = openPane(l, { ...tpane(1), id: pid(9) }, wid(0), wid(9));
    expect(again).toMatchObject({ ok: true, pane: pid(1), workspace: wid(0) });
    // The same shared app through another share: its pane, not a second.
    const other = openPane(l, apane(9, 7, 1, { share_id: shareId(2) }), wid(0), wid(9));
    expect(other).toMatchObject({ ok: true, pane: pid(2), workspace: wid(1) });
  });

  it('opening fills the selected workspace’s empty pane, else makes a workspace after it', () => {
    const l = layoutOf(row(L(1), L(null)), L(2));
    const filled = openPane(l, tpane(5), wid(0), wid(9));
    if (!filled.ok) throw new Error(filled.why);
    expect(shape(filled.layout)).toEqual([[pid(1), pid(5)], [pid(2)]]);
    const made = openPane(filled.layout, tpane(6), wid(0), wid(9));
    if (!made.ok) throw new Error(made.why);
    expect(made.workspace).toBe(wid(9));
    expect(shape(made.layout)).toEqual([[pid(1), pid(5)], [pid(6)], [pid(2)]]);
  });

  it('the 51st pane is refused; an open needing a 21st workspace is refused', () => {
    const fifty = normal(
      ...Array.from({ length: 7 }, (_, w) =>
        split(
          'row',
          Array.from({ length: Math.min(8, 50 - w * 8) }, (_, i) => L(w * 8 + i)),
        ),
      ),
    );
    expect(fifty.panes).toHaveLength(50);
    expect(openPane(fifty, tpane(77), wid(0), wid(777))).toEqual({ ok: false, why: 'panes' });
    const twenty = normal(...Array.from({ length: 20 }, (_, w) => L(w)));
    expect(openPane(twenty, tpane(77), wid(0), wid(777))).toEqual({ ok: false, why: 'workspaces' });
    // With an empty pane to fill, no workspace is needed.
    const room = ok(splitPane(twenty, pid(0), 'right'));
    expect(openPane(room, tpane(77), wid(0), wid(777)).ok).toBe(true);
  });

  it('duplicates the user’s own app only', () => {
    const l = layoutOf(L(1), L(2), L(3));
    l.panes = [apane(1), tpane(2), apane(3, 3, 1, { share_id: shareId(3) })];
    const d = duplicatePane(l, pid(1), pid(9), wid(0), wid(9));
    expect(d.ok).toBe(true);
    expect(duplicatePane(l, pid(2), pid(9), wid(0), wid(9))).toEqual({ ok: false, why: 'duplicate' });
    expect(duplicatePane(l, pid(3), pid(9), wid(0), wid(9))).toEqual({ ok: false, why: 'duplicate' });
  });

  it('splits beside a pane, halving it; refused at 8 leaves or while the empty pane is there', () => {
    const l = normal(row(L(1), L(2)));
    const s = ok(splitPane(l, pid(2), 'bottom'));
    expect(s.workspaces[0]?.root).toEqual(
      split('row', [leaf(pid(1), 5000), split('column', [leaf(pid(2), 5000), leaf(null, 5000)], 5000)]),
    );
    expect(splitPane(s, pid(1), 'left')).toEqual({ ok: false, why: 'empty' });
    const r = ok(splitPane(l, pid(1), 'left'));
    expect(r.workspaces[0]?.root).toEqual(
      split('row', [leaf(null, 2500), leaf(pid(1), 2500), leaf(pid(2), 5000)]),
    );
    const eight = layoutOf(
      split(
        'row',
        Array.from({ length: 8 }, (_, i) => L(i, 1250)),
      ),
    );
    expect(canSplit(eight.workspaces[0] ?? { id: '', root: leaf(null) })).toBe('leaves');
    expect(splitPane(eight, pid(0), 'top')).toEqual({ ok: false, why: 'leaves' });
  });

  it('closes a pane: its split closes up; the empty pane closes too', () => {
    const l = normal(row(L(1), L(2), L(null)), L(3));
    const a = ok(closePane(l, pid(2)));
    expect(shape(a)).toEqual([[pid(1)], [pid(3)]]);
    expect(leaves(a.workspaces[0]?.root ?? leaf(null)).map((x) => x.pane)).toEqual([pid(1), null]);
    const b = ok(closeEmpty(a, wid(0)));
    expect(b.workspaces[0]?.root).toEqual(leaf(pid(1)));
    expect(ok(closePane(b, pid(3))).workspaces.map((w) => w.id)).toEqual([wid(0)]);
  });

  it('moves a pane to another workspace or beside a pane; refused into one with 8 leaves', () => {
    const l = normal(row(L(1), L(2)), L(3));
    const m = ok(movePane(l, pid(2), { workspace: wid(1) }));
    expect(shape(m)).toEqual([[pid(1)], [pid(3), pid(2)]]);
    const b = ok(movePane(l, pid(3), { beside: pid(1), side: 'top' }));
    expect(shape(b)).toEqual([[pid(3), pid(1), pid(2)]]);
    expect(b.workspaces[0]?.root).toEqual(
      split('row', [split('column', [leaf(pid(3), 5000), leaf(pid(1), 5000)], 5000), leaf(pid(2), 5000)]),
    );
    const full = layoutOf(
      L(0),
      split(
        'row',
        Array.from({ length: 8 }, (_, i) => L(i + 1, 1250)),
      ),
    );
    expect(movePane(full, pid(0), { workspace: wid(1) })).toEqual({ ok: false, why: 'leaves' });
  });

  it('swaps two panes, across workspaces', () => {
    const l = layoutOf(row(L(1), L(2)), L(3));
    expect(shape(ok(swapPanes(l, pid(1), pid(3))))).toEqual([[pid(3), pid(2)], [pid(1)]]);
  });

  it('resizes a split by weight: 2 to 8 weights of at least 1000 summing to 10000', () => {
    const l = normal(row(L(1), L(2)));
    expect(ok(resizeSplit(l, wid(0), [], [7000, 3000])).workspaces[0]?.root).toEqual(
      split('row', [leaf(pid(1), 7000), leaf(pid(2), 3000)]),
    );
    expect(resizeSplit(l, wid(0), [], [9500, 500])).toEqual({ ok: false, why: 'weights' });
    expect(resizeSplit(l, wid(0), [], [5000, 4000])).toEqual({ ok: false, why: 'weights' });
    expect(resizeSplit(l, wid(0), [0], [5000, 5000])).toEqual({ ok: false, why: 'missing' });
  });
});

describe('random edit sequences (WB-09)', () => {
  it('[secure] always give a document the control plane takes, already normal', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const r = rng(seed);
      let l = randomLayout(r);
      const n = { next: 1000 };
      for (let step = 0; step < 40; step++) {
        l = randomEdit(r, l, n);
        expect(passes(l), `seed ${seed} step ${step}`).toBe(true);
        for (const w of l.workspaces) expect(leaves(w.root).length).toBeLessThanOrEqual(8);
      }
    }
  });
});

describe('step 3: edge drops, swaps by key, even sizes, inserts', () => {
  it('a pane dropped on an outer edge spans it, 30 % of it, from any workspace', () => {
    const l = normal(row(L(1), L(2)), L(3));
    const left = ok(moveToEdge(l, pid(3), wid(0), 'left'));
    expect(left.workspaces.map((w) => w.id)).toEqual([wid(0)]);
    expect(left.workspaces[0]?.root).toEqual(
      split('row', [leaf(pid(3), 3000), leaf(pid(1), 3500), leaf(pid(2), 3500)]),
    );
    const bottom = ok(moveToEdge(l, pid(1), wid(0), 'bottom'));
    expect(bottom.workspaces[0]?.root).toEqual(split('column', [leaf(pid(2), 7000), leaf(pid(1), 3000)]));
    expect(moveToEdge(l, pid(3), wid(1), 'top')).toEqual({ ok: false, why: 'missing' });
  });

  it('moves beside a leaf by key, the empty pane too; never onto itself', () => {
    const l = normal(row(L(1), L(null)), L(3));
    const m = ok(moveBeside(l, pid(3), wid(0), '', 'bottom'));
    expect(m.workspaces[0]?.root).toEqual(
      split('row', [leaf(pid(1), 5000), split('column', [leaf(null, 5000), leaf(pid(3), 5000)], 5000)]),
    );
    expect(moveBeside(l, pid(1), wid(0), pid(1), 'left')).toEqual({ ok: false, why: 'missing' });
  });

  it('swaps two leaves by key, the empty pane among them', () => {
    const l = normal(row(L(1), L(null), L(2)));
    const s = ok(swapLeaves(l, wid(0), pid(1), ''));
    expect(leaves(s.workspaces[0]?.root ?? leaf(null)).map((x) => x.pane)).toEqual([null, pid(1), pid(2)]);
  });

  it('fills the empty pane with a pane from anywhere', () => {
    const l = normal(row(L(1), L(null)), L(3));
    const f = ok(fillEmpty(l, pid(3), wid(0)));
    expect(shape(f)).toEqual([[pid(1), pid(3)]]);
    expect(fillEmpty(f, pid(1), wid(0))).toEqual({ ok: false, why: 'missing' });
  });

  it('evens the split holding a pane', () => {
    const l = normal(row(L(1, 7000), L(2, 2000), L(3, 1000)));
    const e = ok(evenSizes(l, wid(0), pid(2)));
    expect(e.workspaces[0]?.root).toEqual(
      split('row', [leaf(pid(1), 3334), leaf(pid(2), 3333), leaf(pid(3), 3333)]),
    );
    expect(parentOf(e.workspaces[0]?.root ?? leaf(null), pid(3))).toEqual({ path: [], n: 3 });
    expect(evenSizes(normal(L(1)), wid(0), pid(1))).toEqual({ ok: false, why: 'missing' });
  });

  it('replaces a pane in its place: its leaf and its position among the panes', () => {
    const l = normal(row(L(1), L(2)), L(3));
    const r = ok(replacePane(l, pid(2), tpane(9)));
    expect(shape(r)).toEqual([[pid(1), pid(9)], [pid(3)]]);
    expect(r.panes.map((p) => p.id)).toEqual([pid(1), pid(9), pid(3)]);
    expect(replacePane(l, pid(7), tpane(9))).toEqual({ ok: false, why: 'missing' });
    expect(replacePane(l, pid(2), tpane(3))).toEqual({ ok: false, why: 'missing' });
  });

  it('inserts a new pane beside a leaf or along an edge; refused at 8 leaves', () => {
    const l = normal(row(L(1), L(2)));
    const p = tpane(9);
    const b = ok(insertPane(l, p, { beside: pid(2), side: 'top' }));
    expect(b.workspaces[0]?.root).toEqual(
      split('row', [leaf(pid(1), 5000), split('column', [leaf(pid(9), 5000), leaf(pid(2), 5000)], 5000)]),
    );
    const e = ok(insertPane(l, p, { edge: 'right', workspace: wid(0) }));
    expect(e.workspaces[0]?.root).toEqual(
      split('row', [leaf(pid(1), 3500), leaf(pid(2), 3500), leaf(pid(9), 3000)]),
    );
    const eight = normal(
      split(
        'row',
        Array.from({ length: 8 }, (_, i) => L(i, 1250)),
      ),
    );
    expect(insertPane(eight, p, { edge: 'left', workspace: wid(0) })).toEqual({ ok: false, why: 'leaves' });
  });
});
