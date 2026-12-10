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
 * The tiling's geometry (ADR-0015 §5.1, §5.2), in CSS pixels: every pane's
 * rectangle from its workspace's tree, the dividers between them, the weights
 * a divider's drag or keys give, where a drop lands, the fit rule (§4.7) and a
 * pane's neighbours. Pure: the view (components/workspace/Tiling.tsx) places
 * D's own elements and the frames' slots from it, and never moves a slot in
 * the DOM.
 *
 * A divider has two widths: its visible gap, and its hit area (§5.2: 8 px on a
 * fine pointer, 24 px on a coarse one). Where the hit area is wider than the
 * gap it reaches over the neighbouring panes' bodies, so each body keeps that
 * much padding of D's own on that side (pad): the frame inside starts past it,
 * and a press anywhere in a hit area lands on D's elements, never on a frame.
 */

import { MIN_WEIGHT, TOTAL_WEIGHT, type Dir, type LeafNode, type TreeNode } from './model';
import { keyOf, type Side } from './ops';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** One leaf's place. */
export interface Tile {
  /** Its pane's ID, or '' for the empty pane. */
  key: string;
  leaf: LeafNode;
  /** Its position among the tree's leaves, in pre-order. */
  index: number;
  rect: Rect;
  /** Which of its sides border a divider (not the workspace's edge). */
  inner: Record<Side, boolean>;
}

/** The gap between two neighbours of a split, and the split it sizes. */
export interface Divider {
  /** The split's path (child indices from the root). */
  path: number[];
  /** Between child `index` and `index + 1`. */
  index: number;
  /** row: a vertical divider (moves left and right); column: horizontal. */
  dir: Dir;
  /** The visible gap. */
  gap: Rect;
  /** Where it takes the pointer: the gap, widened to the hit width. */
  hit: Rect;
  /** The split's length along its direction, less its gaps (px). */
  total: number;
  /** The split's weights as they are. */
  weights: number[];
}

export interface Tiling {
  tiles: Tile[];
  dividers: Divider[];
}

const NO_SIDES: Record<Side, boolean> = { left: false, right: false, top: false, bottom: false };

/**
 * Every leaf's rectangle in `box`, `gap` px between neighbours, and the
 * dividers, `hit` px wide where they take the pointer. Integer pixels: the
 * last child of each split ends at its parent's edge, whatever the rounding.
 */
export function tile(root: TreeNode, box: Rect, gap: number, hit: number = gap): Tiling {
  const tiles: Tile[] = [];
  const dividers: Divider[] = [];
  const walk = (n: TreeNode, r: Rect, path: number[], inner: Record<Side, boolean>): void => {
    if (n.kind === 'leaf') {
      tiles.push({ key: keyOf(n), leaf: n, index: tiles.length, rect: r, inner });
      return;
    }
    const row = n.dir === 'row';
    const k = n.children.length;
    const total = Math.max(0, (row ? r.w : r.h) - gap * (k - 1));
    const sum = n.children.reduce((s, c) => s + c.weight, 0) || 1;
    const start = row ? r.x : r.y;
    const end = row ? r.x + r.w : r.y + r.h;
    let at = start;
    let acc = 0;
    n.children.forEach((c, i) => {
      acc += c.weight;
      const last = i === k - 1;
      const stop = last ? end : start + Math.round((total * acc) / sum) + gap * i;
      const size = Math.max(0, stop - at);
      const cr = row ? { x: at, y: r.y, w: size, h: r.h } : { x: r.x, y: at, w: r.w, h: size };
      const ci = row
        ? { ...inner, left: inner.left || i > 0, right: inner.right || !last }
        : { ...inner, top: inner.top || i > 0, bottom: inner.bottom || !last };
      walk(c, cr, [...path, i], ci);
      if (!last) {
        const g = row ? { x: stop, y: r.y, w: gap, h: r.h } : { x: r.x, y: stop, w: r.w, h: gap };
        const widen = Math.max(0, (hit - gap) / 2);
        dividers.push({
          path,
          index: i,
          dir: n.dir,
          gap: g,
          hit: row
            ? { ...g, x: g.x - widen, w: gap + 2 * widen }
            : { ...g, y: g.y - widen, h: gap + 2 * widen },
          total,
          weights: n.children.map((x) => x.weight),
        });
      }
      at = stop + gap;
    });
  };
  walk(root, box, [], NO_SIDES);
  return { tiles, dividers };
}

/** How far a body's frame keeps off each side bordering a divider: what the
 * divider's hit area reaches over (tile's doc). */
export function pad(gap: number, hit: number): number {
  return Math.max(0, Math.ceil((hit - gap) / 2));
}

/** A pane's body: its rectangle below its header. */
export function bodyOf(r: Rect, head: number): Rect {
  const h = Math.min(head, r.h);
  return { x: r.x, y: r.y + h, w: r.w, h: r.h - h };
}

/**
 * The weights a divider's drag of `delta` px gives its split: the two
 * neighbours trade, each kept at MIN_WEIGHT at least; integers summing to
 * TOTAL_WEIGHT. The others are unchanged.
 */
export function dragWeights(d: Pick<Divider, 'index' | 'total' | 'weights'>, delta: number): number[] {
  const w = [...d.weights];
  const a = w[d.index] ?? 0;
  const b = w[d.index + 1] ?? 0;
  const raw = d.total > 0 ? Math.round((delta / d.total) * TOTAL_WEIGHT) : 0;
  const dw = Math.max(MIN_WEIGHT - a, Math.min(b - MIN_WEIGHT, raw));
  w[d.index] = a + dw;
  w[d.index + 1] = b - dw;
  return w;
}

/** A keyboard step (§5.4: 5 % per press; Home and End to the ends). */
export function keyWeights(
  d: Pick<Divider, 'index' | 'weights'>,
  key: 'back' | 'forward' | 'home' | 'end',
): number[] {
  const w = [...d.weights];
  const a = w[d.index] ?? 0;
  const b = w[d.index + 1] ?? 0;
  const want =
    key === 'back' ? -500 : key === 'forward' ? 500 : key === 'home' ? -TOTAL_WEIGHT : TOTAL_WEIGHT;
  const dw = Math.max(MIN_WEIGHT - a, Math.min(b - MIN_WEIGHT, want));
  w[d.index] = a + dw;
  w[d.index + 1] = b - dw;
  return w;
}

/** The tree with the split at `path` given `weights` (a resize, live). */
export function withWeights(n: TreeNode, path: readonly number[], weights: readonly number[]): TreeNode {
  if (n.kind === 'leaf') return n;
  const [h, ...rest] = path;
  if (h === undefined)
    return { ...n, children: n.children.map((c, i) => ({ ...c, weight: weights[i] ?? c.weight })) };
  return { ...n, children: n.children.map((c, i) => (i === h ? withWeights(c, rest, weights) : c)) };
}

export type Zone = Side | 'centre';

/** Where in a pane a drop at (x, y) lands (§5.2): the outer quarter of a
 * side splits it there, the rest swaps (or fills the empty pane). */
export function zoneAt(r: Rect, x: number, y: number): Zone {
  const fx = r.w > 0 ? (x - r.x) / r.w : 0.5;
  const fy = r.h > 0 ? (y - r.y) / r.h : 0.5;
  const d: [Side, number][] = [
    ['left', fx],
    ['right', 1 - fx],
    ['top', fy],
    ['bottom', 1 - fy],
  ];
  d.sort((p, q) => p[1] - q[1]);
  const near = d[0];
  return near !== undefined && near[1] < 0.25 ? near[0] : 'centre';
}

/** The band (px) along a workspace's outer edges where a drop spans that
 * whole edge (§5.2, amended at step 3). */
export const EDGE_BAND = 22;

/** The workspace edge a drop at (x, y) in `box` is on, or null. */
export function edgeAt(box: Rect, x: number, y: number, band: number = EDGE_BAND): Side | null {
  const d: [Side, number][] = [
    ['left', x - box.x],
    ['right', box.x + box.w - x],
    ['top', y - box.y],
    ['bottom', box.y + box.h - y],
  ];
  if (d.some(([, v]) => v < 0)) return null;
  d.sort((p, q) => p[1] - q[1]);
  const near = d[0];
  return near !== undefined && near[1] < band ? near[0] : null;
}

/** Where a pane dropped on `zone` of `r` would go, for the outline. */
export function landing(r: Rect, zone: Zone): Rect {
  switch (zone) {
    case 'left':
      return { ...r, w: r.w / 2 };
    case 'right':
      return { ...r, x: r.x + r.w / 2, w: r.w / 2 };
    case 'top':
      return { ...r, h: r.h / 2 };
    case 'bottom':
      return { ...r, y: r.y + r.h / 2, h: r.h / 2 };
    default:
      return r;
  }
}

/** Where a pane dropped on the workspace's `side` edge would go. */
export function edgeLanding(box: Rect, side: Side): Rect {
  const f = 0.3;
  switch (side) {
    case 'left':
      return { ...box, w: box.w * f };
    case 'right':
      return { ...box, x: box.x + box.w * (1 - f), w: box.w * f };
    case 'top':
      return { ...box, h: box.h * f };
    default:
      return { ...box, y: box.y + box.h * (1 - f), h: box.h * f };
  }
}

/** The fit rule's least pane, header included (§4.7). */
export const FIT = { w: 280, h: 160 } as const;

/** Whether every pane of `root` gets FIT at least in `box`. */
export function fits(root: TreeNode, box: Rect, gap: number): boolean {
  if (box.w <= 0 || box.h <= 0) return true;
  return tile(root, box, gap).tiles.every((t) => t.rect.w >= FIT.w && t.rect.h >= FIT.h);
}

/**
 * The leaf next to `key` on `side` (Move left, right, up, down; §5.4), in
 * the unit square: of the leaves across that side's edge, the one sharing the
 * most of it. Null where `key` is on the workspace's own edge.
 */
export function neighbour(root: TreeNode, key: string, side: Side): string | null {
  const U = 1_000_000;
  const { tiles } = tile(root, { x: 0, y: 0, w: U, h: U }, 0);
  const me = tiles.find((t) => t.key === key);
  if (me === undefined) return null;
  const r = me.rect;
  let best: { key: string; share: number } | null = null;
  for (const t of tiles) {
    if (t === me) continue;
    const o = t.rect;
    const touches =
      side === 'left'
        ? o.x + o.w === r.x
        : side === 'right'
          ? o.x === r.x + r.w
          : side === 'top'
            ? o.y + o.h === r.y
            : o.y === r.y + r.h;
    if (!touches) continue;
    const share =
      side === 'left' || side === 'right'
        ? Math.min(r.y + r.h, o.y + o.h) - Math.max(r.y, o.y)
        : Math.min(r.x + r.w, o.x + o.w) - Math.max(r.x, o.x);
    if (share > 0 && (best === null || share > best.share)) best = { key: t.key, share };
  }
  return best?.key ?? null;
}

/** Whether `key` already spans the workspace's whole `side` edge (Move to
 * that edge would change nothing). */
export function spansEdge(root: TreeNode, key: string, side: Side): boolean {
  const U = 1_000_000;
  const me = tile(root, { x: 0, y: 0, w: U, h: U }, 0).tiles.find((t) => t.key === key);
  if (me === undefined) return false;
  const r = me.rect;
  switch (side) {
    case 'left':
      return r.x === 0 && r.y === 0 && r.h === U;
    case 'right':
      return r.x + r.w === U && r.y === 0 && r.h === U;
    case 'top':
      return r.y === 0 && r.x === 0 && r.w === U;
    default:
      return r.y + r.h === U && r.x === 0 && r.w === U;
  }
}
