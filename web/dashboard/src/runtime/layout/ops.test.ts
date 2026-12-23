// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
import { checkRule, decode, encode, leaf, leaves, panesOf, split, type Layout } from './model';
import { normalise } from './normalise';
import {
  bringPane,
  canSplit,
  closeEmpty,
  closePane,
  closePaneIn,
  closeWorkspace,
  createWorkspace,
  duplicatePane,
  fillEmpty,
  insertPane,
  movePane,
  openPane,
  renameWorkspace,
  replacePane,
  resizeSplit,
  splitPane,
  type Edit,
} from './ops';

const normal = (...a: Parameters<typeof layoutOf>): Layout => normalise(layoutOf(...a)).layout;
const ok = (e: Edit): Layout => {
  if (!e.ok) throw new Error(`refused: ${e.why}`);
  return e.layout;
};
const passes = (l: Layout) => checkRule(encode(l)) === 0;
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

  it('closes a workspace and its panes; the last one leaves none', () => {
    const l = layoutOf(row(L(1), L(2)), L(3));
    const out = ok(closeWorkspace(l, wid(0)));
    expect(shape(out)).toEqual([[pid(3)]]);
    expect(out.panes.map((p) => p.id)).toEqual([pid(3)]);
    const last = ok(closeWorkspace(out, wid(1)));
    expect(last).toEqual({ workspaces: [], panes: [] });
    expect(passes(last)).toBe(true);
  });

  it('the last pane closed takes its workspace with it, the last workspace’s too; so does its empty pane', () => {
    const l = layoutOf(L(1), row(L(2), L(null)));
    const one = ok(closePane(l, pid(1)));
    expect(one.workspaces.map((w) => w.id)).toEqual([wid(1)]);
    const blank = ok(closePane(one, pid(2)));
    expect(blank.workspaces).toEqual([{ id: wid(1), root: leaf(null) }]);
    expect(ok(closeEmpty(blank, wid(1)))).toEqual({ workspaces: [], panes: [] });
    expect(ok(closePane(layoutOf(L(3)), pid(3)))).toEqual({ workspaces: [], panes: [] });
  });

  it('from none, a workspace can be made, and opening a pane makes one', () => {
    const none: Layout = { workspaces: [], panes: [] };
    expect(ok(createWorkspace(none, wid(1), '')).workspaces).toEqual([{ id: wid(1), root: leaf(null) }]);
    const opened = openPane(none, tpane(5), '', wid(9));
    expect(opened).toMatchObject({ ok: true, pane: pid(5), workspace: wid(9) });
    if (opened.ok) expect(shape(opened.layout)).toEqual([[pid(5)]]);
  });
});

describe('panes: open, duplicate, split, close, move, swap, resize', () => {
  it('opening shows a resource’s pane if it has one: one terminal, one shared app by resource, one share', () => {
    const l = layoutOf(L(1), L(2));
    l.panes = [tpane(1), apane(2, 7, 1, { share_id: shareId(1) })];
    const again = openPane(l, { ...tpane(1), id: pid(9) }, wid(0), wid(9));
    expect(again).toMatchObject({ ok: true, pane: pid(1), workspace: wid(0) });
    // The same shared app through another share reuses its pane.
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

describe('random edit sequences', () => {
  it('always give a document the control plane takes, already normal, down to no workspace and up again', () => {
    let emptied = 0;
    let begun = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const r = rng(seed);
      let l = randomLayout(r);
      const n = { next: 1000 };
      for (let step = 0; step < 40; step++) {
        const had = l.workspaces.length;
        l = randomEdit(r, l, n);
        if (had > 0 && l.workspaces.length === 0) emptied++;
        if (had === 0 && l.workspaces.length > 0) begun++;
        expect(passes(l), `seed ${seed} step ${step}`).toBe(true);
        for (const w of l.workspaces) expect(leaves(w.root).length).toBeLessThanOrEqual(8);
      }
    }
    expect(emptied).toBeGreaterThan(10);
    expect(begun).toBeGreaterThan(10);
  });
});

describe('edge drops, swaps by key, even sizes, inserts', () => {
  it('fills the empty pane with a pane from anywhere', () => {
    const l = normal(row(L(1), L(null)), L(3));
    const f = ok(fillEmpty(l, pid(3), wid(0)));
    expect(shape(f)).toEqual([[pid(1), pid(3)]]);
    expect(fillEmpty(f, pid(1), wid(0))).toEqual({ ok: false, why: 'missing' });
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
    const b = ok(insertPane(l, p, wid(0), { beside: pid(2), side: 'top' }));
    expect(b.workspaces[0]?.root).toEqual(
      split('row', [leaf(pid(1), 5000), split('column', [leaf(pid(9), 5000), leaf(pid(2), 5000)], 5000)]),
    );
    const e = ok(insertPane(l, p, wid(0), { edge: 'right' }));
    expect(e.workspaces[0]?.root).toEqual(
      split('row', [leaf(pid(1), 3500), leaf(pid(2), 3500), leaf(pid(9), 3000)]),
    );
    const eight = normal(
      split(
        'row',
        Array.from({ length: 8 }, (_, i) => L(i, 1250)),
      ),
    );
    expect(insertPane(eight, p, wid(0), { edge: 'left' })).toEqual({ ok: false, why: 'leaves' });
  });
});

describe('a pane in more than one workspace', () => {
  const both = () => ok(bringPane(normal(row(L(1), L(2)), row(L(3), L(null))), pid(2), wid(1)));
  const homes = (l: Layout) => l.panes.find((p) => p.id === pid(2))?.homes;
  const cells = (l: Layout) => encode(l).cells;

  it('is live where it was brought; the workspace it was in keeps every cell, that one away', () => {
    const before = normal(row(L(1), L(2)), row(L(3), L(null)));
    const l = both();
    expect(cells(l).filter((c) => c.workspace === 0)).toEqual(
      cells(before)
        .filter((c) => c.workspace === 0)
        .map((c) => (c.pane === pid(2) ? { ...c, away: 1 } : c)),
    );
    expect(shape(l)).toEqual([
      [pid(1), pid(2)],
      [pid(3), pid(2)],
    ]);
    expect(homes(l)).toEqual([wid(1), wid(0)]);
    expect(passes(l)).toBe(true);
    expect(decode(encode(l))).toEqual(l);
  });

  it('brought back, the two change places and nothing moves', () => {
    const l = both();
    const back = ok(bringPane(l, pid(2), wid(0)));
    expect(homes(back)).toEqual([wid(0), wid(1)]);
    expect(back.workspaces).toEqual(l.workspaces);
  });

  it('closed where it is live, it is live where it was last', () => {
    const three = ok(bringPane(ok(createWorkspace(both(), wid(5), wid(1))), pid(2), wid(5)));
    expect(homes(three)).toEqual([wid(5), wid(1), wid(0)]);
    const two = ok(closePaneIn(three, pid(2), wid(5)));
    expect(homes(two)).toEqual([wid(1), wid(0)]);
    expect(homes(ok(closeWorkspace(three, wid(5))))).toEqual([wid(1), wid(0)]);
    const one = ok(closePaneIn(two, pid(2), wid(1)));
    expect(homes(one)).toBeUndefined();
    expect(shape(one)).toEqual([[pid(1), pid(2)], [pid(3)]]);
  });

  it('closed where it is away, only that leaf goes', () => {
    const l = ok(closePaneIn(both(), pid(2), wid(0)));
    expect(shape(l)).toEqual([[pid(1)], [pid(3), pid(2)]]);
    expect(homes(l)).toBeUndefined();
  });

  it('moved to a workspace that has it away, it is live in the leaf there', () => {
    const l = both();
    const moved = ok(movePane(l, pid(2), { workspace: wid(0) }));
    expect(shape(moved)).toEqual([[pid(1), pid(2)], [pid(3)]]);
    expect(moved.workspaces[0]).toEqual(l.workspaces[0]);
    expect(homes(moved)).toBeUndefined();
  });

  it('moved to a full workspace that has it away, it takes no more room there', () => {
    const l = normal(
      split(
        'row',
        Array.from({ length: 8 }, (_, i) => L(i, 1250)),
      ),
      L(null),
    );
    const moved = ok(movePane(ok(bringPane(l, pid(2), wid(1))), pid(2), { workspace: wid(0) }));
    expect(moved).toEqual({ ...l, workspaces: [l.workspaces[0]] });
  });

  it('moved on, it leaves the other away; moved where it is away, it stays away', () => {
    const l = ok(createWorkspace(both(), wid(5), wid(1)));
    const live = ok(fillEmpty(l, pid(2), wid(5)));
    expect(homes(live)).toEqual([wid(5), wid(0)]);
    const away = ok(fillEmpty(l, pid(2), wid(5), wid(0)));
    expect(homes(away)).toEqual([wid(1), wid(5)]);
    expect(shape(away)).toEqual([[pid(1)], [pid(3), pid(2)], [pid(2)]]);
  });

  it('every leaf with a pane counts towards the 50', () => {
    let l = normal(
      ...Array.from({ length: 6 }, (_, w) => row(...Array.from({ length: 8 }, (_, i) => L(w * 8 + i)))),
    );
    for (const w of [90, 91, 92]) l = ok(createWorkspace(l, wid(w), null));
    l = ok(bringPane(ok(bringPane(l, pid(0), wid(90))), pid(1), wid(91)));
    expect(bringPane(l, pid(2), wid(92))).toEqual({ ok: false, why: 'panes' });
    expect(openPane(l, tpane(99), wid(92), wid(93))).toEqual({ ok: false, why: 'panes' });
  });
});
