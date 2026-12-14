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

// The panes placed from the tree: today's three layouts come
// out as today's grids, and any tree's panes tile the grid without overlap.

import { describe, expect, it } from 'vitest';
import { rng } from '@/test-layout';
import { leaf, split, TOTAL_WEIGHT, type TreeNode } from './model';
import { place } from './place';

const HALF = 'minmax(0, 5000fr)';

describe('place: later trees', () => {
  it('a pane beside two stacked ones spans their rows, the lower head’s row too', () => {
    const p = place(
      split('row', [leaf('a', 5000), split('column', [leaf('b', 5000), leaf('c', 5000)], 5000)]),
    );
    expect(p.grid).toEqual({
      gridTemplateColumns: `${HALF} ${HALF}`,
      gridTemplateRows: `auto ${HALF} auto ${HALF}`,
    });
    expect(p.leaves.map((l) => [l.leaf.pane, l.head.gridRow, l.body.gridRow, l.body.gridColumn])).toEqual([
      ['a', '1', '2 / 5', '1 / 2'],
      ['b', '1', '2 / 3', '2 / 3'],
      ['c', '3', '4 / 5', '2 / 3'],
    ]);
  });

  /** A random tree as the rules allow: 2 to 8 children, directions alternating. */
  function tree(
    r: ReturnType<typeof rng>,
    depth: number,
    dir: 'row' | 'column',
    weight: number,
    n: { i: number },
  ): TreeNode {
    if (depth === 0 || r.chance(0.35)) return leaf(`p${n.i++}`, weight);
    const k = 2 + r.int(3);
    const ws = Array.from({ length: k }, () => 1);
    let left = TOTAL_WEIGHT - k * 1000;
    for (let i = 0; i < k; i++) {
      const add = i === k - 1 ? left : r.int(left + 1);
      ws[i] = 1000 + add;
      left -= add;
    }
    const other = dir === 'row' ? 'column' : 'row';
    return split(
      dir,
      ws.map((w) => tree(r, depth - 1, other, w, n)),
      weight,
    );
  }

  it('any tree: every pane a rectangle of its own, none overlapping, the whole grid covered', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      const p = place(tree(r, 4, r.chance(0.5) ? 'row' : 'column', TOTAL_WEIGHT, { i: 0 }));
      const cols = String(p.grid.gridTemplateColumns).split(') ').length;
      const rows = String(p.grid.gridTemplateRows)
        .split(' ')
        .filter((x) => x === 'auto').length;
      const span = (s: unknown): [number, number] => {
        const [a, b] = String(s).split(' / ').map(Number);
        return [a ?? 0, b ?? (a ?? 0) + 1];
      };
      // Cells of the body rows (even rows), by column: each taken once.
      const taken = new Map<string, string>();
      for (const l of p.leaves) {
        const [c0, c1] = span(l.body.gridColumn);
        const [r0, r1] = span(l.body.gridRow);
        expect(span(l.head.gridColumn), `seed ${seed}`).toEqual([c0, c1]);
        expect(Number(l.head.gridRow) + 1, `seed ${seed}: a head right above its body`).toBe(r0);
        for (let c = c0; c < c1; c++)
          for (let y = r0; y < r1; y++) {
            if (y % 2 === 1) continue; // a head row, another pane's head in it
            const at = `${c},${y}`;
            expect(taken.get(at), `seed ${seed}: two panes in one cell`).toBeUndefined();
            taken.set(at, String(l.leaf.pane));
          }
      }
      expect(taken.size, `seed ${seed}: every body cell covered`).toBe(cols * rows);
    }
  });
});
