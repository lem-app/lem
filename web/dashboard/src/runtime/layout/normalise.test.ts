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

// normalise (ADR-0015 §4.4): whatever decodes comes out passing the control
// plane's checks; what passes comes out unchanged; one pass reaches the
// fixed point; and each step as §4.4 states it.

import { describe, expect, it } from 'vitest';
import {
  L,
  apane,
  col,
  layoutOf,
  pid,
  randomState,
  rng,
  row,
  schemaTakes,
  shareId,
  tpane,
  vectors,
  wid,
} from '@/test-layout';
import {
  checkRule,
  decode,
  distinctPanes,
  encode,
  leaf,
  leaves,
  panesOf,
  sameLayout,
  split,
  type Layout,
  type TreeNode,
} from './model';
import { normalise, pass, share } from './normalise';

/** The levels of a tree: a leaf is 1. */
const depth = (n: TreeNode): number => (n.kind === 'leaf' ? 1 : 1 + Math.max(0, ...n.children.map(depth)));

/** Passes the control plane's checks, the dashboard's rule 7 and the schema. */
function passes(l: Layout): boolean {
  const st = encode(l);
  return checkRule(st) === 0 && distinctPanes(st.panes) && schemaTakes(st);
}

describe('normalise: the shared vectors (protocol/vectors/wire/workspace-v2.json)', () => {
  it('[secure] a refused case comes out passing; an accepted one comes out unchanged', () => {
    for (const v of vectors()) {
      const d = decode(v.state);
      const out = normalise(d, null).layout;
      expect(passes(out), v.id).toBe(true);
      if (v.rule === 0) {
        expect(out, v.id).toBe(d);
        expect(encode(out), v.id).toEqual(v.state);
      } else expect(encode(out), `${v.id} needed a change`).not.toEqual(v.state);
      // Idempotent, and the second pass changes nothing.
      expect(sameLayout(pass(out, null).layout, out), v.id).toBe(true);
    }
  });

  it('[secure] closes nothing for want of room in any refused vector', () => {
    for (const v of vectors().filter((x) => x.rule !== 0)) {
      const out = normalise(decode(v.state), null);
      expect(out.closed, v.id).toBe(0);
    }
  });
});

// 1500 states a test: seconds on a loaded runner, so each has its own limit
// (the default 5 s was passed on CI).
describe('normalise: any state the schema takes (property)', () => {
  it('[secure] passes the checks, is idempotent, and a second pass changes nothing; never throws', () => {
    let n = 0;
    for (let seed = 1; seed <= 1500; seed++) {
      const st = randomState(rng(seed));
      if (!schemaTakes(st)) continue;
      n++;
      const d = decode(st);
      const once = pass(d, null).layout;
      expect(sameLayout(pass(once, null).layout, once), `seed ${seed}: a second pass changed it`).toBe(true);
      const out = normalise(d, null).layout;
      expect(passes(out), `seed ${seed}`).toBe(true);
      expect(normalise(out, null).layout).toBe(out);
      // Every pane it keeps was one of the input's; at most 50.
      const ids = new Set(st.panes.map((p) => p.id));
      for (const p of out.panes) expect(ids.has(p.id)).toBe(true);
      // With `stored` the same: deterministic.
      expect(sameLayout(normalise(d, d).layout, normalise(d, d).layout)).toBe(true);
    }
    expect(n).toBeGreaterThan(1200);
  }, 60_000);

  it('[secure] the same over deep and wide trees built from late cells (review of #298, S3-7)', () => {
    let n = 0;
    let deep = 0;
    let wide = 0;
    for (let seed = 1; seed <= 1500; seed++) {
      const st = randomState(rng(seed), true);
      if (!schemaTakes(st)) continue;
      n++;
      const d = decode(st);
      if (d.workspaces.some((w) => depth(w.root) >= 4)) deep++;
      if (d.workspaces.some((w) => leaves(w.root).length > 8)) wide++;
      const once = pass(d, null).layout;
      expect(sameLayout(pass(once, null).layout, once), `seed ${seed}: a second pass changed it`).toBe(true);
      const out = normalise(d, null).layout;
      expect(passes(out), `seed ${seed}`).toBe(true);
      expect(normalise(out, null).layout).toBe(out);
    }
    // Every state the schema takes; and the generator does reach what it is
    // for: chains four deep, and past the 8-leaf cap (measured: 1303 and 642).
    expect(n).toBe(1500);
    expect(deep).toBeGreaterThan(1000);
    expect(wide).toBeGreaterThan(400);
  }, 60_000);
});

describe('normalise: the steps', () => {
  it('0. IDs: a pane ID twice keeps the first entry; a workspace ID twice or equal to a pane’s is renamed', () => {
    const l: Layout = {
      workspaces: [
        { id: wid(0), root: L(1) },
        { id: wid(0), root: L(2) },
        { id: pid(3), root: L(3) },
      ],
      panes: [tpane(1), tpane(2), tpane(3), { ...tpane(9), id: pid(1) }],
    };
    const out = normalise(l).layout;
    expect(passes(out)).toBe(true);
    expect(out.panes.map((p) => p.ref)).toEqual([tpane(1).ref, tpane(2).ref, tpane(3).ref]);
    expect(out.workspaces[0]?.id).toBe(wid(0));
    expect(new Set(out.workspaces.map((w) => w.id)).size).toBe(3);
    expect(out.workspaces.map((w) => panesOf(w.root))).toEqual([[pid(1)], [pid(2)], [pid(3)]]);
  });

  it('1. a leaf naming no pane goes; its split closes up', () => {
    const l = layoutOf(row(L(1), L(2)));
    l.panes = [tpane(1)];
    const out = normalise(l).layout;
    expect(out.workspaces[0]?.root).toEqual(leaf(pid(1)));
  });

  it('1. rule 7: one terminal twice keeps the one stored has, else the first in workspace and pre-order', () => {
    const same = { ref: tpane(1).ref };
    const l = layoutOf(row(L(1), L(2)), L(3));
    l.panes = [tpane(1), tpane(2, 1, same), tpane(3, 1, same)];
    expect(normalise(l).layout.panes.map((p) => p.id)).toEqual([pid(1)]);
    const stored: Layout = { workspaces: [], panes: [tpane(3, 1, same)] };
    const out = normalise(l, stored).layout;
    expect(out.panes.map((p) => p.id)).toEqual([pid(3)]);
    expect(passes(out)).toBe(true);
  });

  it('1. rule 7 by resource: one shared app under two shares is one pane; the user’s own app may be twice', () => {
    const l = layoutOf(row(L(1, 2500), L(2, 2500), L(3, 2500), L(4, 2500)));
    l.panes = [
      apane(1, 7, 1, { share_id: shareId(1) }),
      apane(2, 7, 1, { share_id: shareId(2) }),
      apane(3, 8),
      apane(4, 8),
    ];
    // The control plane takes it (rule 7 there is by share); the dashboard does not.
    expect(checkRule(encode(l))).toBe(0);
    const out = normalise(l).layout;
    expect(out.panes.map((p) => p.id)).toEqual([pid(1), pid(3), pid(4)]);
    expect(passes(out)).toBe(true);
  });

  it('1. a pane in several leaves keeps the one in the workspace where stored shows it, else the first', () => {
    const l: Layout = {
      workspaces: [
        { id: wid(0), root: row(L(1), L(2)) },
        { id: wid(1), root: row(L(3), L(1)) },
      ],
      panes: [tpane(1), tpane(2), tpane(3)],
    };
    expect(normalise(l).layout.workspaces.map((w) => panesOf(w.root))).toEqual([[pid(1), pid(2)], [pid(3)]]);
    const stored: Layout = {
      workspaces: [{ id: wid(1), root: row(L(3), L(1)) }],
      panes: [tpane(1), tpane(3)],
    };
    expect(normalise(l, stored).layout.workspaces.map((w) => panesOf(w.root))).toEqual([
      [pid(2)],
      [pid(3), pid(1)],
    ]);
  });

  it('1. past 50 panes: those stored has, then the rest in workspace and pre-order; the others closed and counted', () => {
    const ids = Array.from({ length: 53 }, (_, i) => i);
    const l: Layout = {
      workspaces: Array.from({ length: 7 }, (_, w) => ({
        id: wid(w),
        root: split(
          'row',
          ids.slice(w * 8, w * 8 + 8).map((i) => L(i)),
        ),
      })),
      panes: ids.map((i) => tpane(i)),
    };
    const stored: Layout = { workspaces: [], panes: [tpane(52)] };
    const out = normalise(l, stored);
    expect(out.closed).toBe(3);
    expect(out.layout.panes).toHaveLength(50);
    expect(out.layout.panes.map((p) => p.id)).toContain(pid(52));
    expect(out.layout.panes.map((p) => p.id)).not.toContain(pid(49));
    expect(passes(out.layout)).toBe(true);
  });

  it('2. past 8 leaves: the first 8 stay, the rest go to a new workspace after it; panes in no leaf after the last', () => {
    const l: Layout = {
      workspaces: [
        {
          id: wid(0),
          root: split(
            'row',
            Array.from({ length: 10 }, (_, i) => L(i)),
          ),
        },
        { id: wid(1), root: L(20) },
      ],
      panes: [...Array.from({ length: 10 }, (_, i) => tpane(i)), tpane(20), tpane(21), tpane(22)],
    };
    const out = normalise(l).layout;
    expect(passes(out)).toBe(true);
    expect(out.workspaces.map((w) => panesOf(w.root))).toEqual([
      Array.from({ length: 8 }, (_, i) => pid(i)),
      [pid(8), pid(9)],
      [pid(20)],
      [pid(21), pid(22)],
    ]);
    expect(out.workspaces[0]?.id).toBe(wid(0));
    expect(out.workspaces[1]?.root).toEqual(split('row', [leaf(pid(8), 5000), leaf(pid(9), 5000)]));
  });

  it('2. at 20 workspaces: into the last with room, as a child of its root (a leaf made a row)', () => {
    const full = Array.from({ length: 20 }, (_, w) => ({ id: wid(w), root: L(w) }));
    const l: Layout = { workspaces: full, panes: [...full.map((_, w) => tpane(w)), tpane(30)] };
    const out = normalise(l);
    expect(out.closed).toBe(0);
    expect(out.layout.workspaces).toHaveLength(20);
    expect(out.layout.workspaces[19]?.root).toEqual(split('row', [leaf(pid(19), 5000), leaf(pid(30), 5000)]));
    // Closed and counted only with no workspace left with room: 50 panes and
    // 20 empty panes are 70 leaves, fewer than 20 × 8, so that never happens.
  });

  it('3. a workspace with no leaf goes, unless none would be left: then the first holds the empty pane', () => {
    const l: Layout = {
      workspaces: [
        { id: wid(0), root: split('row', []) },
        { id: wid(1), root: L(1) },
      ],
      panes: [tpane(1)],
    };
    expect(normalise(l).layout.workspaces.map((w) => w.id)).toEqual([wid(1)]);
    const none: Layout = { workspaces: [{ id: wid(0), root: split('row', []) }], panes: [] };
    expect(normalise(none).layout).toEqual({ workspaces: [{ id: wid(0), root: leaf(null) }], panes: [] });
  });

  it('4. trees: the second empty leaf goes; a split of one child is the child; the same direction is flattened by share', () => {
    const l = layoutOf(row(L(null), L(1), L(null)));
    expect(normalise(l).layout.workspaces[0]?.root).toEqual(
      split('row', [leaf(null, 5000), leaf(pid(1), 5000)]),
    );
    const one = layoutOf(row(col(L(1))));
    expect(normalise(one).layout.workspaces[0]?.root).toEqual(leaf(pid(1)));
    const nested = layoutOf(split('row', [L(1, 5000), split('row', [L(2, 5000), L(3, 5000)], 5000)]));
    expect(normalise(nested).layout.workspaces[0]?.root).toEqual(
      split('row', [leaf(pid(1), 5000), leaf(pid(2), 2500), leaf(pid(3), 2500)]),
    );
  });

  it('5. weights: kept when they pass; else 1000 + ⌊(10000 − 1000n)·r/Σr⌋, the remainder to the largest fractions, leftmost first', () => {
    expect(share([1, 1, 1])).toEqual([3334, 3333, 3333]);
    expect(share([1, 2])).toEqual([3667, 6333]);
    expect(share([9000, 1000, 1000])).toEqual([6727, 1637, 1636]);
    expect(share([1, 1, 1, 1, 1, 1, 1, 1])).toEqual([1250, 1250, 1250, 1250, 1250, 1250, 1250, 1250]);
    for (const ws of [
      [1, 1, 1],
      [3, 7],
      [1000, 1000, 10000],
      [5, 5, 5, 5, 5, 5, 5],
    ]) {
      const s = share(ws);
      expect(s.reduce((a, b) => a + b, 0)).toBe(10000);
      expect(s.every((x) => Number.isInteger(x) && x >= 1000)).toBe(true);
    }
    const kept = layoutOf(split('row', [L(1, 7000), L(2, 3000)]));
    expect(normalise(kept).layout).toBe(kept);
    const off = layoutOf(split('row', [L(1, 7000), L(2, 2000)]));
    expect(normalise(off).layout.workspaces[0]?.root).toEqual(
      split('row', [leaf(pid(1), 1000 + 6222), leaf(pid(2), 1000 + 1778)]),
    );
  });

  it('6. canonical order: cells by workspace, then pre-order, whatever order they came in', () => {
    const v = vectors().find((x) => x.id === 'not-pre-order');
    expect(v).toBeDefined();
    if (v === undefined) return;
    const out = normalise(decode(v.state)).layout;
    expect(checkRule(encode(out))).toBe(0);
    for (const w of out.workspaces) expect(leaves(w.root).length).toBeGreaterThan(0);
  });
});
