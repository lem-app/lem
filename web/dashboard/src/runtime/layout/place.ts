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

/**
 * Where each pane goes, from its workspace's tree (ADR-0015 §5.1): every
 * frame slot stays a child of one flat container, in the order its pane was
 * made, and is only placed. Nothing here moves an element: a moved iframe
 * reloads, and drops its connection.
 *
 * The container is one CSS grid, its tracks drawn from the tree's edges:
 *
 *   - a column between each two neighbouring x edges, sized by the share of
 *     the width between them (fr, so the gaps come off first);
 *   - for each y edge but the last, a row for the heads of the panes whose
 *     top is there (auto: the head's own height), then a row sized by the
 *     share of the height to the next edge.
 *
 * A pane's head spans its columns in the head row of its top edge, and its
 * body (the frame slot, the state card over it) every row from the one after
 * that head row to its bottom edge. A tree is a guillotine cut of the box,
 * so every edge is a real boundary between panes, and a pane across an edge
 * simply spans its tracks. Today's layouts come out as today's grids exactly:
 * one pane is a column and `auto minmax(0, 1fr)`; side by side two equal
 * columns; one above the other `auto 1fr auto 1fr` in one column.
 *
 * The rectangles are set through React's style prop (CSSOM, which the
 * dashboard's `style-src 'self'` allows).
 */

import type { CSSProperties } from 'react';
import { TOTAL_WEIGHT, type LeafNode, type TreeNode } from './model';

/** One leaf's place: its head's and its body's grid area. */
export interface Placed {
  leaf: LeafNode;
  /** Its position among the tree's leaves, in pre-order. */
  index: number;
  /** Its top is below the workspace's top (a gap above its head). */
  below: boolean;
  /** Its left is right of the workspace's left. */
  right: boolean;
  head: CSSProperties;
  body: CSSProperties;
}

export interface Placement {
  /** The container's tracks. */
  grid: CSSProperties;
  /** Every leaf, in pre-order. */
  leaves: Placed[];
}

interface Box {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

/** Edges in units of 1 / TOTAL_WEIGHT², so a two-level tree's are exact. */
const UNIT = TOTAL_WEIGHT * TOTAL_WEIGHT;

/** Each leaf's box, in pre-order. */
function boxes(n: TreeNode, b: Box, out: { leaf: LeafNode; box: Box }[]): void {
  if (n.kind === 'leaf') {
    out.push({ leaf: n, box: b });
    return;
  }
  const total = n.children.reduce((s, c) => s + c.weight, 0) || 1;
  const across = n.dir === 'row' ? b.x1 - b.x0 : b.y1 - b.y0;
  let at = n.dir === 'row' ? b.x0 : b.y0;
  let sum = 0;
  n.children.forEach((c, i) => {
    sum += c.weight;
    // The last child ends at the parent's edge, whatever the rounding.
    const end =
      i === n.children.length - 1
        ? n.dir === 'row'
          ? b.x1
          : b.y1
        : (n.dir === 'row' ? b.x0 : b.y0) + Math.round((across * sum) / total);
    boxes(c, n.dir === 'row' ? { ...b, x0: at, x1: end } : { ...b, y0: at, y1: end }, out);
    at = end;
  });
}

const sorted = (xs: number[]): number[] => [...new Set(xs)].sort((a, b) => a - b);

/** A track sized by its share of the whole: `minmax(0, <n>fr)`. */
const fr = (size: number): string => `minmax(0, ${size / TOTAL_WEIGHT}fr)`;

/** The grid of a tree, and where each of its leaves goes. */
export function place(root: TreeNode): Placement {
  const list: { leaf: LeafNode; box: Box }[] = [];
  boxes(root, { x0: 0, x1: UNIT, y0: 0, y1: UNIT }, list);
  const xs = sorted(list.flatMap((l) => [l.box.x0, l.box.x1]));
  const ys = sorted(list.flatMap((l) => [l.box.y0, l.box.y1]));
  const cols: string[] = [];
  for (let i = 0; i + 1 < xs.length; i++) cols.push(fr((xs[i + 1] ?? 0) - (xs[i] ?? 0)));
  const rows: string[] = [];
  for (let i = 0; i + 1 < ys.length; i++) rows.push('auto', fr((ys[i + 1] ?? 0) - (ys[i] ?? 0)));
  const leaves = list.map(({ leaf, box }, index): Placed => {
    const c0 = xs.indexOf(box.x0) + 1;
    const c1 = xs.indexOf(box.x1) + 1;
    const r = ys.indexOf(box.y0);
    const r1 = ys.indexOf(box.y1);
    const column = `${c0} / ${c1}`;
    return {
      leaf,
      index,
      below: box.y0 > 0,
      right: box.x0 > 0,
      head: { gridColumn: column, gridRow: `${2 * r + 1}` },
      body: { gridColumn: column, gridRow: `${2 * r + 2} / ${2 * r1 + 1}` },
    };
  });
  return { grid: { gridTemplateColumns: cols.join(' '), gridTemplateRows: rows.join(' ') }, leaves };
}
