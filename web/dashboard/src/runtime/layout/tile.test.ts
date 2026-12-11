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

// The tiling's geometry (ADR-0015 §5.1, §5.2, §5.4, §4.7): rectangles that
// cover the box with the gaps between them, dividers whose hit area the
// bodies' padding keeps clear of every frame, drag and key weights that stay
// within the rules, drop zones, the fit rule and neighbours.

import { describe, expect, it } from 'vitest';
import { leaf, split, type TreeNode } from './model';
import {
  bodyOf,
  dragWeights,
  edgeAt,
  FIT,
  fits,
  keyWeights,
  neighbour,
  pad,
  spansEdge,
  tile,
  withWeights,
  zoneAt,
  type Rect,
} from './tile';

const box: Rect = { x: 0, y: 0, w: 1000, h: 600 };
const inside = (a: Rect, b: Rect) =>
  a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;
const overlap = (a: Rect, b: Rect) =>
  Math.min(a.x + a.w, b.x + b.w) > Math.max(a.x, b.x) && Math.min(a.y + a.h, b.y + b.h) > Math.max(a.y, b.y);
const area = (r: Rect) => r.w * r.h;

const nested: TreeNode = split('row', [
  leaf('a', 4000),
  split('column', [leaf('b', 3000), split('row', [leaf('c', 5000), leaf(null, 5000)], 7000)], 6000),
]);

describe('tile', () => {
  it('covers the box: the rectangles and the gaps add up, none overlap', () => {
    for (const gap of [0, 4, 8]) {
      const { tiles, dividers } = tile(nested, box, gap);
      expect(tiles.map((t) => t.key)).toEqual(['a', 'b', 'c', '']);
      for (const t of tiles) expect(inside(t.rect, box)).toBe(true);
      for (const [i, t] of tiles.entries())
        for (const u of tiles.slice(i + 1)) expect(overlap(t.rect, u.rect)).toBe(false);
      for (const d of dividers) for (const t of tiles) expect(overlap(d.gap, t.rect)).toBe(false);
      const covered = tiles.reduce((s, t) => s + area(t.rect), 0);
      expect(covered).toBeLessThanOrEqual(area(box));
      expect(covered).toBeGreaterThanOrEqual(area(box) - gap * (box.w + 2 * box.h));
    }
  });

  it('gives each child its weight’s share of the length less the gaps', () => {
    const { tiles } = tile(
      split('row', [leaf('a', 2500), leaf('b', 7500)]),
      { x: 0, y: 0, w: 1004, h: 10 },
      4,
    );
    expect(tiles.map((t) => t.rect.w)).toEqual([250, 750]);
    expect(tiles[1]?.rect.x).toBe(254);
  });

  it('marks which sides border a divider', () => {
    const { tiles } = tile(nested, box, 4);
    expect(tiles[0]?.inner).toEqual({ left: false, right: true, top: false, bottom: false });
    expect(tiles[3]?.inner).toEqual({ left: true, right: false, top: true, bottom: false });
  });

  it('[secure] a divider’s hit area lands on the bodies’ padding, never on a frame (§5.2)', () => {
    for (const [gap, hit] of [
      [4, 8],
      [4, 24],
      [8, 8],
      [8, 24],
      [1, 8],
    ] as const) {
      const { tiles, dividers } = tile(nested, box, gap, hit);
      const p = pad(gap, hit);
      // Where a frame may be: each body less its padding on the sides that
      // border a divider.
      const frames = tiles.map((t) => {
        const r = bodyOf(t.rect, 0);
        const l = t.inner.left ? p : 0;
        const top = t.inner.top ? p : 0;
        return {
          x: r.x + l,
          y: r.y + top,
          w: r.w - l - (t.inner.right ? p : 0),
          h: r.h - top - (t.inner.bottom ? p : 0),
        };
      });
      for (const d of dividers) {
        expect(d.dir === 'row' ? d.hit.w : d.hit.h).toBeGreaterThanOrEqual(hit);
        for (const f of frames) expect(overlap(d.hit, f)).toBe(false);
      }
    }
  });
});

describe('weights', () => {
  const d = { index: 0, total: 1000, weights: [5000, 5000] };

  it('a drag trades between the two neighbours, at least 1000 each, summing to 10000', () => {
    expect(dragWeights(d, 100)).toEqual([6000, 4000]);
    expect(dragWeights(d, -900)).toEqual([1000, 9000]);
    expect(dragWeights(d, 2000)).toEqual([9000, 1000]);
    expect(dragWeights({ index: 1, total: 900, weights: [3000, 3000, 4000] }, 90)).toEqual([
      3000, 4000, 3000,
    ]);
  });

  it('a key moves 5 %; Home and End to the ends', () => {
    expect(keyWeights(d, 'forward')).toEqual([5500, 4500]);
    expect(keyWeights(d, 'back')).toEqual([4500, 5500]);
    expect(keyWeights(d, 'home')).toEqual([1000, 9000]);
    expect(keyWeights(d, 'end')).toEqual([9000, 1000]);
  });

  it('[secure] any drag gives weights rule 4 takes (integers, at least 1000, summing to 10000)', () => {
    for (let delta = -1200; delta <= 1200; delta += 37) {
      const root = split('row', [leaf('p1', 3000), leaf('p2', 3000), leaf('p3', 4000)]);
      const { dividers } = tile(root, box, 4);
      for (const div of dividers) {
        const w = withWeights(root, div.path, dragWeights(div, delta));
        const ws = w.kind === 'split' ? w.children.map((c) => c.weight) : [];
        expect(ws.reduce((s, x) => s + x, 0)).toBe(10000);
        for (const x of ws) {
          expect(Number.isInteger(x)).toBe(true);
          expect(x).toBeGreaterThanOrEqual(1000);
        }
      }
    }
  });
});

describe('drops', () => {
  const r: Rect = { x: 100, y: 100, w: 400, h: 200 };
  it('the outer quarter of a side splits there; the rest is the centre', () => {
    expect(zoneAt(r, 110, 200)).toBe('left');
    expect(zoneAt(r, 490, 200)).toBe('right');
    expect(zoneAt(r, 300, 105)).toBe('top');
    expect(zoneAt(r, 300, 295)).toBe('bottom');
    expect(zoneAt(r, 300, 200)).toBe('centre');
  });

  it('a band along the workspace’s outer edge spans it', () => {
    expect(edgeAt(box, 5, 300)).toBe('left');
    expect(edgeAt(box, 995, 300)).toBe('right');
    expect(edgeAt(box, 500, 590)).toBe('bottom');
    expect(edgeAt(box, 500, 300)).toBeNull();
    expect(edgeAt(box, -5, 300)).toBeNull();
  });
});

describe('fit rule and neighbours', () => {
  it('every pane gets 280 × 160 or the workspace does not fit', () => {
    const two = split('row', [leaf('a', 5000), leaf('b', 5000)]);
    expect(fits(two, { x: 0, y: 0, w: 600, h: 400 }, 4)).toBe(true);
    expect(fits(two, { x: 0, y: 0, w: 500, h: 400 }, 4)).toBe(false);
    expect(fits(leaf('a'), { x: 0, y: 0, w: 300, h: 150 }, 4)).toBe(false);
  });

  it('a drag towards one big pane stops at the least and keeps the panes tiled', () => {
    // Four panes, two columns, on a desktop (1040 px: a 1280 px window less
    // the sidebar; 912 px: a 1440 px one at 125 % zoom). The report: the
    // root's divider dragged far right left a column at 10 %, below FIT,
    // and the fit rule showed one pane at a time.
    const four = split('row', [
      split('column', [leaf('a'), leaf('b')], 5000),
      split('column', [leaf('c'), leaf('d')], 5000),
    ]);
    for (const w of [1040, 912]) {
      const all: Rect = { x: 0, y: 0, w, h: 700 };
      for (const delta of [2000, -2000]) {
        const div = tile(four, all, 8, 8, FIT).dividers.find((d) => d.path.length === 0);
        if (div === undefined) throw new Error('no root divider');
        const dragged = withWeights(four, div.path, dragWeights(div, delta));
        expect(fits(dragged, all, 8)).toBe(true);
        for (const t of tile(dragged, all, 8, 8, FIT).tiles) expect(t.rect.w).toBeGreaterThanOrEqual(FIT.w);
      }
    }
    // Weights saved on a bigger screen: tiled here at FIT at least, the
    // weights kept; a box too small for the shape shows one at a time.
    const saved = withWeights(four, [], [1000, 9000]);
    const small: Rect = { x: 0, y: 0, w: 912, h: 700 };
    expect(fits(saved, small, 8)).toBe(true);
    for (const t of tile(saved, small, 8, 8, FIT).tiles) expect(t.rect.w).toBeGreaterThanOrEqual(FIT.w);
    expect(saved.kind === 'split' && saved.children.map((c) => c.weight)).toEqual([1000, 9000]);
    expect(fits(saved, { x: 0, y: 0, w: 560, h: 700 }, 8)).toBe(false);
    // A pane the least raised (10 % drawn at 280 of 1000 px): a drag and a
    // key step move on from where it is drawn, no jump.
    const raised = { index: 0, total: 1000, weights: [1000, 9000], sizes: [280, 720], mins: [280, 280] };
    expect(dragWeights(raised, 20)).toEqual([3000, 7000]);
    expect(keyWeights(raised, 'forward')).toEqual([3300, 6700]);
    expect(keyWeights(raised, 'home')).toEqual([2800, 7200]);
  });

  it('finds the pane across each side, and whether one spans an edge', () => {
    expect(neighbour(nested, 'a', 'right')).toBe('c');
    expect(neighbour(nested, 'b', 'left')).toBe('a');
    expect(neighbour(nested, 'b', 'bottom')).toBe('c');
    expect(neighbour(nested, '', 'left')).toBe('c');
    expect(neighbour(nested, 'a', 'left')).toBeNull();
    expect(spansEdge(nested, 'a', 'left')).toBe(true);
    expect(spansEdge(nested, 'b', 'top')).toBe(false);
  });
});
