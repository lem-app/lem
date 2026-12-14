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

// Where a divider's hit area is wider than its gap, the panes beside it keep that much padding
// (pad),
// so a press in a hit area lands on D's elements, never on a frame.

import { MIN_WEIGHT, TOTAL_WEIGHT, leaf, split, type Dir, type LeafNode, type TreeNode } from './model';
import { pruneLeaves } from './normalise';
import { keyOf, type Side } from './ops';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Tile {
  key: string;
  leaf: LeafNode;
  index: number;
  rect: Rect;
  inner: Record<Side, boolean>;
}

export interface Divider {
  path: number[];
  index: number;
  dir: Dir;
  gap: Rect;
  hit: Rect;
  total: number;
  weights: number[];
  sizes: number[];
  mins: number[];
}

export interface Tiling {
  tiles: Tile[];
  dividers: Divider[];
}

const NO_SIDES: Record<Side, boolean> = { left: false, right: false, top: false, bottom: false };

export interface Size {
  w: number;
  h: number;
}

export function need(n: TreeNode, gap: number, least: Size = FIT): Size {
  if (n.kind === 'leaf') return { w: least.w, h: least.h };
  const cs = n.children.map((c) => need(c, gap, least));
  const gaps = gap * Math.max(0, cs.length - 1);
  const sum = (f: (s: Size) => number) => cs.reduce((s, c) => s + f(c), 0) + gaps;
  const max = (f: (s: Size) => number) => cs.reduce((m, c) => Math.max(m, f(c)), 0);
  return n.dir === 'row'
    ? { w: sum((s) => s.w), h: max((s) => s.h) }
    : { w: max((s) => s.w), h: sum((s) => s.h) };
}

function share(total: number, weights: readonly number[], mins: readonly number[]): number[] | null {
  if (mins.reduce((s, m) => s + m, 0) > total) return null;
  const fixed = weights.map(() => false);
  for (;;) {
    const room = total - mins.reduce((s, m, i) => s + (fixed[i] ? m : 0), 0);
    const W = weights.reduce((s, w, i) => s + (fixed[i] ? 0 : w), 0) || 1;
    const sizes = weights.map((w, i) => (fixed[i] ? (mins[i] ?? 0) : (room * w) / W));
    const low = sizes.map((s, i) => !fixed[i] && s < (mins[i] ?? 0));
    if (!low.some(Boolean)) return fixed.some(Boolean) ? sizes : null;
    low.forEach((l, i) => {
      if (l) fixed[i] = true;
    });
  }
}

// Weights stay as they are where the least raised a pane, so a bigger box shows them again.
export function tile(
  root: TreeNode,
  box: Rect,
  gap: number,
  hit: number = gap,
  least: Size = { w: 0, h: 0 },
): Tiling {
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
    const mins = n.children.map((c) => {
      const s = need(c, gap, least);
      return row ? s.w : s.h;
    });
    const weights = n.children.map((c) => c.weight);
    const raised = share(total, weights, mins);
    const sizes: number[] = [];
    let at = start;
    let acc = 0;
    let got = 0;
    n.children.forEach((c, i) => {
      acc += c.weight;
      got += raised?.[i] ?? 0;
      const last = i === k - 1;
      const stop = last ? end : start + Math.round(raised === null ? (total * acc) / sum : got) + gap * i;
      const size = Math.max(0, stop - at);
      sizes.push(size);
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
          weights: [...weights],
          // Filled in by the end of this loop, before anyone reads it.
          sizes,
          mins,
        });
      }
      at = stop + gap;
    });
  };
  walk(root, box, [], NO_SIDES);
  return { tiles, dividers };
}

export function pad(gap: number, hit: number): number {
  return Math.max(0, Math.ceil((hit - gap) / 2));
}

export function bodyOf(r: Rect, head: number): Rect {
  const h = Math.min(head, r.h);
  return { x: r.x, y: r.y + h, w: r.w, h: r.h - h };
}

type Pair = Pick<Divider, 'index' | 'weights'> & Partial<Pick<Divider, 'sizes' | 'mins'>>;

function trade(d: Pair, span: number, px: number, fallback: number): number[] {
  const w = [...d.weights];
  const a = w[d.index] ?? 0;
  const pair = a + (w[d.index + 1] ?? 0);
  const lo = d.mins?.[d.index] ?? 0;
  const hi = span - (d.mins?.[d.index + 1] ?? 0);
  const held = lo <= hi ? Math.max(lo, Math.min(hi, px)) : px;
  const raw = span > 0 ? Math.round((held / span) * pair) : fallback;
  const na = Math.max(MIN_WEIGHT, Math.min(pair - MIN_WEIGHT, raw));
  w[d.index] = na;
  w[d.index + 1] = pair - na;
  return w;
}

// Kept at each pane's least length, so a drag never flips the view to one pane at a time.
export function dragWeights(d: Pair & Pick<Divider, 'total'>, delta: number): number[] {
  const a = d.weights[d.index] ?? 0;
  const b = d.weights[d.index + 1] ?? 0;
  const sum = d.weights.reduce((s, x) => s + x, 0) || TOTAL_WEIGHT;
  const sa = d.sizes?.[d.index] ?? (d.total * a) / sum;
  const sb = d.sizes?.[d.index + 1] ?? (d.total * b) / sum;
  return trade(d, sa + sb, sa + delta, a);
}

export function keyWeights(d: Pair, key: 'back' | 'forward' | 'home' | 'end'): number[] {
  const a = d.weights[d.index] ?? 0;
  const b = d.weights[d.index + 1] ?? 0;
  const want =
    key === 'back' ? -500 : key === 'forward' ? 500 : key === 'home' ? -TOTAL_WEIGHT : TOTAL_WEIGHT;
  const na = Math.max(MIN_WEIGHT, Math.min(a + b - MIN_WEIGHT, a + want));
  const sa = d.sizes?.[d.index];
  const sb = d.sizes?.[d.index + 1];
  if (sa === undefined || sb === undefined || a + b <= 0) return trade(d, 0, 0, na);
  // From the sizes as drawn, so a step never jumps.
  const span = sa + sb;
  return trade(d, span, sa + (want / (a + b)) * span, na);
}

export function withWeights(n: TreeNode, path: readonly number[], weights: readonly number[]): TreeNode {
  if (n.kind === 'leaf') return n;
  const [h, ...rest] = path;
  if (h === undefined)
    return { ...n, children: n.children.map((c, i) => ({ ...c, weight: weights[i] ?? c.weight })) };
  return { ...n, children: n.children.map((c, i) => (i === h ? withWeights(c, rest, weights) : c)) };
}

export type Zone = Side | 'centre';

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

export const EDGE_BAND = 22;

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

export const FIT = { w: 280, h: 160 } as const;

// From the tree's shape alone, never its weights, so no drag changes the answer.
export function fits(root: TreeNode, box: Rect, gap: number): boolean {
  if (box.w <= 0 || box.h <= 0) return true;
  const n = need(root, gap);
  return box.w >= n.w && box.h >= n.h;
}

export function placed(
  root: TreeNode,
  moved: string | null,
  to: { edge: Side } | { beside: string; side: Side },
): TreeNode {
  const lone = leaf(moved);
  const rest = moved === null ? root : pruneLeaves(root, (x) => x.pane !== moved);
  const dirOf = (s: Side): Dir => (s === 'left' || s === 'right' ? 'row' : 'column');
  if ('edge' in to) return split(dirOf(to.edge), [lone, rest]);
  const walk = (n: TreeNode): TreeNode =>
    n.kind === 'leaf'
      ? keyOf(n) === to.beside
        ? split(dirOf(to.side), [lone, n], n.weight)
        : n
      : { ...n, children: n.children.map(walk) };
  return walk(rest);
}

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
