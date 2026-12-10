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
 * normalise(layout, stored) of ADR-0015 §4.4: one total, deterministic
 * function run after every edit, every migration and every merge, before
 * anything is shown or written. Its output passes the control plane's checks
 * (§4.3, checkRule) and the dashboard's stricter rule 7 (distinctPanes) for
 * any layout, decoded from any state the schema accepts; a layout that
 * already passes both comes back unchanged. `stored` is the last document
 * read from the control plane (in a merge, the remote one): it only breaks
 * ties.
 *
 * The steps, in §4.4's order. A second pass changes nothing (the order
 * makes it so); that is checked at every call, and loud if not (NotSettled):
 *
 *   0. IDs (rule 1, which §4.4's steps do not name): a pane repeating an
 *      earlier pane's ID is dropped (the leaves naming the ID name the first);
 *      a workspace repeating an earlier workspace's ID, or a pane's, gets a
 *      derived one (freshId of its old ID and position).
 *   1. Panes: leaves naming no pane go; of panes breaking rule 7, the one
 *      `stored` has is kept, else the first in workspace and pre-order (then
 *      the panes in no leaf, in document order); a pane in several leaves
 *      keeps the leaf in the workspace where `stored` shows it, else the
 *      first; past 50 panes, those `stored` has, then the others in that
 *      order (the rest closed and counted).
 *   2. Overflow: past 20 workspaces (only a merge makes more), those `stored`
 *      has, then the others in order, are kept and the rest's panes are in no
 *      leaf; a workspace past 8 leaves keeps its first 8 in pre-order; the
 *      rest go, 8 at a time, to a new workspace after it, and the panes in no
 *      leaf to new workspaces after the last, while there are fewer than 20;
 *      else into the last workspace with room, as a child of its root (a leaf
 *      root becomes a row); else they are closed and counted.
 *   3. Workspaces: one with no leaf goes, unless none would be left: the
 *      first then stays, holding the empty pane.
 *   4. Trees, bottom up: the second and later empty leaves go; a split of no
 *      child goes; a split of one child is that child (with its weight); a
 *      child split of its parent's direction is flattened into the parent,
 *      each grandchild's weight scaled by its parent's share.
 *   5. Weights: a split whose weights pass rule 4 keeps them; otherwise each
 *      of n children gets 1000 + ⌊(10000 − 1000n)·r/Σr⌋ of its weight r, and
 *      the remainder goes one unit at a time to the largest fractional parts,
 *      leftmost first. A root weighs 10000.
 *   6. Canonical order: encode writes cells by workspace, then pre-order.
 */

import {
  MAX_CHILDREN,
  MAX_LEAVES,
  MAX_PANES,
  MAX_WORKSPACES,
  MIN_WEIGHT,
  TOTAL_WEIGHT,
  freshId,
  leaf,
  leaves,
  paneKeys,
  panesOf,
  sameLayout,
  split,
  type Item,
  type Layout,
  type LeafNode,
  type PaneDoc,
  type TreeNode,
} from './model';

export interface Normalised {
  layout: Layout;
  /** Panes closed for want of room (50 panes, 20 workspaces): said to the user. */
  closed: number;
}

/** Not a release build (vitest, the dev server): a second pass that still
 * changes the layout throws, so a test meets it. */
const STRICT = import.meta.env.DEV;

/** A second pass of normalise changed what the first returned (review of
 * #298, S3-1): a bug of this build's, said, never passed over quietly. */
export class NotSettled extends Error {
  constructor() {
    super('normalise: a second pass changed the layout');
    this.name = 'NotSettled';
  }
}

/** How many passes a release build makes before it gives up (NotSettled). */
const MAX_PASSES = 4;

/**
 * One pass, and a second that must change nothing (§4.4: the order of the
 * steps makes it so). If it does, that is loud: thrown where this is not a
 * release (STRICT); in a release, logged, and more passes are made until one
 * changes nothing. One that still does is returned as it is, and the
 * dashboard's own check before any write keeps it from the control plane
 * and shows the refused-write banner (§4.6).
 */
export function normalise(input: Layout, stored: Layout | null = null): Normalised {
  const first = pass(input, stored);
  if (sameLayout(first.layout, input)) return { layout: input, closed: first.closed };
  let l = first.layout;
  let closed = first.closed;
  for (let i = 1; i < MAX_PASSES; i++) {
    const r = pass(l, stored);
    closed += r.closed;
    if (sameLayout(r.layout, l)) return { layout: l, closed };
    if (i === 1) {
      const e = new NotSettled();
      if (STRICT) throw e;
      // A line of text, the same in every browser's console: the runtime
      // harness fails a spec on it (web/tests-runtime/tests/lib/fixtures.ts).
      console.error(`${e.name}: ${e.message}`);
    }
    l = r.layout;
  }
  return { layout: l, closed };
}

/** One pass of §4.4's steps (exported for the tests' fixed-point check). */
export function pass(input: Layout, stored: Layout | null): Normalised {
  let closed = 0;
  // 0. IDs.
  const panes: PaneDoc[] = [];
  const paneIds = new Set<string>();
  for (const p of input.panes) {
    if (paneIds.has(p.id)) continue;
    paneIds.add(p.id);
    panes.push(p);
  }
  const taken = new Set<string>([...paneIds, ...input.workspaces.map((w) => w.id)]);
  const wsIds = new Set<string>();
  let workspaces: Item[] = input.workspaces.map((w, i) => {
    const root = clone(w.root);
    if (!wsIds.has(w.id) && !paneIds.has(w.id)) {
      wsIds.add(w.id);
      return { ...w, root };
    }
    const id = freshId(`${w.id}/${i}`, taken);
    taken.add(id);
    wsIds.add(id);
    return { ...w, id, root };
  });

  // 1. Panes.
  const byId = new Map(panes.map((p) => [p.id, p]));
  workspaces = workspaces.map((w) => ({ ...w, root: prune(w.root, (id) => byId.has(id)) }));
  /** Panes in workspace and pre-order, then those in no leaf, in document order. */
  const order = (): string[] => {
    const seen = new Set<string>();
    for (const w of workspaces) for (const id of panesOf(w.root)) seen.add(id);
    for (const p of panes) seen.add(p.id);
    return [...seen];
  };
  const storedIds = new Set(stored?.panes.map((p) => p.id) ?? []);
  const storedFirst = (ids: string[]) => [
    ...ids.filter((id) => storedIds.has(id)),
    ...ids.filter((id) => !storedIds.has(id)),
  ];
  // Rule 7 (and by resource for shared apps).
  const keys = new Set<string>();
  const kept = new Set<string>();
  for (const id of storedFirst(order())) {
    const p = byId.get(id);
    if (p === undefined) continue;
    const ks = paneKeys(p);
    if (ks.some((k) => keys.has(k))) continue;
    for (const k of ks) keys.add(k);
    kept.add(id);
  }
  // A pane in several leaves: the leaf where stored shows it, else the first.
  const storedWs = new Map<string, string>();
  for (const w of stored?.workspaces ?? []) for (const id of panesOf(w.root)) storedWs.set(id, w.id);
  const leafOf = new Map<string, { lf: LeafNode; ws: string }>();
  for (const w of workspaces) {
    for (const lf of leaves(w.root)) {
      if (lf.pane === null || !kept.has(lf.pane)) continue;
      const had = leafOf.get(lf.pane);
      const home = storedWs.get(lf.pane);
      if (had === undefined || (had.ws !== home && w.id === home)) leafOf.set(lf.pane, { lf, ws: w.id });
    }
  }
  // Past 50 panes.
  const fifty = new Set(storedFirst(order().filter((id) => kept.has(id))).slice(0, MAX_PANES));
  for (const id of kept) {
    if (fifty.has(id)) continue;
    kept.delete(id);
    closed++;
  }
  workspaces = workspaces.map((w) => ({
    ...w,
    root: pruneLeaves(
      w.root,
      (lf) => lf.pane === null || (kept.has(lf.pane) && leafOf.get(lf.pane)?.lf === lf),
    ),
  }));
  const outPanes = panes.filter((p) => kept.has(p.id));

  // 2. Overflow.
  const storedWsIds = new Set(stored?.workspaces.map((w) => w.id) ?? []);
  if (workspaces.length > MAX_WORKSPACES) {
    const keep = new Set(
      [
        ...workspaces.filter((w) => storedWsIds.has(w.id)),
        ...workspaces.filter((w) => !storedWsIds.has(w.id)),
      ].slice(0, MAX_WORKSPACES),
    );
    workspaces = workspaces.filter((w) => keep.has(w));
  }
  const placed = new Set<string>();
  for (const w of workspaces) for (const id of panesOf(w.root)) placed.add(id);
  const homeless = outPanes.filter((p) => !placed.has(p.id)).map((p) => p.id);
  const after: string[][] = workspaces.map(() => []);
  workspaces = workspaces.map((w, i) => {
    const all = leaves(w.root);
    if (all.length <= MAX_LEAVES) return w;
    const keepLeaves = new Set(all.slice(0, MAX_LEAVES));
    for (const lf of all.slice(MAX_LEAVES)) if (lf.pane !== null) after[i]?.push(lf.pane);
    return { ...w, root: pruneLeaves(w.root, (lf) => keepLeaves.has(lf)) };
  });
  const out: Item[] = [];
  const spill: string[] = [];
  let consumed = 0;
  /** Workspaces there will be: those made so far and those still to come. */
  const total = () => out.length + (workspaces.length - consumed);
  const make = (ids: string[]): Item => {
    const first = ids[0] ?? '';
    const id = freshId(first, taken);
    taken.add(id);
    const root =
      ids.length === 1
        ? leaf(first)
        : split(
            'row',
            ids.map((x) => leaf(x, 1)),
          );
    return { id, root };
  };
  const chunks = (ids: string[]): string[][] => {
    const c: string[][] = [];
    for (let i = 0; i < ids.length; i += MAX_LEAVES) c.push(ids.slice(i, i + MAX_LEAVES));
    return c;
  };
  for (const [i, w] of workspaces.entries()) {
    out.push(w);
    consumed++;
    for (const c of chunks(after[i] ?? [])) {
      if (total() < MAX_WORKSPACES) out.push(make(c));
      else spill.push(...c);
    }
  }
  for (const c of chunks(homeless)) {
    if (out.length < MAX_WORKSPACES) out.push(make(c));
    else spill.push(...c);
  }
  for (const id of spill) {
    let at = -1;
    for (let i = out.length - 1; i >= 0; i--) {
      const w = out[i];
      if (w !== undefined && leaves(w.root).length < MAX_LEAVES && canTakeChild(w.root)) {
        at = i;
        break;
      }
    }
    const w = out[at];
    if (w === undefined) {
      kept.delete(id);
      closed++;
      continue;
    }
    out[at] = { ...w, root: addChild(w.root, id) };
  }
  workspaces = out;
  const finalPanes = outPanes.filter((p) => kept.has(p.id));

  // 3. Workspaces with no leaf.
  const withLeaf = workspaces.filter((w) => leaves(w.root).length > 0);
  if (withLeaf.length > 0) workspaces = withLeaf;
  else {
    const first = workspaces[0] ?? input.workspaces[0];
    workspaces = [{ ...(first ?? { id: freshId('', taken) }), root: leaf(null) }];
  }

  // 4 and 5. Trees and weights.
  workspaces = workspaces.map((w) => {
    let emptySeen = false;
    const once = pruneLeaves(w.root, (lf) => {
      if (lf.pane !== null) return true;
      if (emptySeen) return false;
      emptySeen = true;
      return true;
    });
    const root = simplify(once) ?? leaf(null);
    return { ...w, root: weigh({ ...root, weight: TOTAL_WEIGHT }) };
  });

  return { layout: { workspaces, panes: finalPanes }, closed };
}

/** A copy of a tree: every leaf its own object, which step 1 tells apart. */
function clone(n: TreeNode): TreeNode {
  return n.kind === 'leaf' ? { ...n } : { ...n, children: n.children.map(clone) };
}

/** The tree with the leaves naming a pane `keep` refuses removed. */
function prune(n: TreeNode, keep: (paneId: string) => boolean): TreeNode {
  return pruneLeaves(n, (lf) => lf.pane === null || keep(lf.pane));
}

/** The tree with the leaves `keep` refuses removed (splits left as they are:
 * step 4 settles them). A root leaf removed leaves a split of no child. */
export function pruneLeaves(n: TreeNode, keep: (lf: LeafNode) => boolean): TreeNode {
  const walk = (x: TreeNode): TreeNode | null => {
    if (x.kind === 'leaf') return keep(x) ? x : null;
    const children = x.children.map(walk).filter((c): c is TreeNode => c !== null);
    return { ...x, children };
  };
  return walk(n) ?? split('row', [], n.weight);
}

function canTakeChild(root: TreeNode): boolean {
  return root.kind === 'leaf' || root.children.length < MAX_CHILDREN;
}

/** `paneId` as a child of the root; a leaf root becomes a row of it and the pane. */
function addChild(root: TreeNode, paneId: string): TreeNode {
  if (root.kind === 'leaf') return split('row', [{ ...root, weight: 1 }, leaf(paneId, 1)], root.weight);
  const mean = root.children.reduce((s, c) => s + c.weight, 0) / Math.max(1, root.children.length);
  return { ...root, children: [...root.children, leaf(paneId, mean > 0 ? mean : 1)] };
}

/** Step 4, bottom up: no split of no child or of one; no child split of its
 * parent's direction. Null for a split left with no child. */
function simplify(n: TreeNode): TreeNode | null {
  if (n.kind === 'leaf') return n;
  const kids: TreeNode[] = [];
  for (const c of n.children) {
    const s = simplify(c);
    if (s === null) continue;
    if (s.kind === 'split' && s.dir === n.dir) {
      const sum = s.children.reduce((t, g) => t + g.weight, 0);
      for (const g of s.children)
        kids.push({ ...g, weight: sum > 0 ? (s.weight * g.weight) / sum : s.weight });
    } else kids.push(s);
  }
  if (kids.length === 0) return null;
  if (kids.length === 1) {
    const only = kids[0];
    return only === undefined ? null : { ...only, weight: n.weight };
  }
  return { ...n, children: kids };
}

/** Whether a split's children's weights pass rule 4. */
function weightsPass(ws: number[]): boolean {
  return (
    ws.every((w) => Number.isInteger(w) && w >= MIN_WEIGHT) && ws.reduce((s, w) => s + w, 0) === TOTAL_WEIGHT
  );
}

/** Step 5: weights that pass rule 4, every split, top down. */
function weigh(n: TreeNode): TreeNode {
  if (n.kind === 'leaf') return n;
  const ws = n.children.map((c) => c.weight);
  const next = weightsPass(ws) ? ws : share(ws);
  return { ...n, children: n.children.map((c, i) => weigh({ ...c, weight: next[i] ?? MIN_WEIGHT })) };
}

/** 1000 + ⌊(10000 − 1000n)·r/Σr⌋ each, the remainder by largest fraction,
 * leftmost first. A weight that is not positive counts as 1. */
export function share(raw: number[]): number[] {
  const r = raw.map((w) => (Number.isFinite(w) && w > 0 ? w : 1));
  const n = r.length;
  const sum = r.reduce((s, w) => s + w, 0);
  const spare = TOTAL_WEIGHT - MIN_WEIGHT * n;
  const base = r.map((w) => Math.floor((spare * w) / sum));
  const frac = r.map((w, i) => (spare * w) / sum - (base[i] ?? 0));
  let left = spare - base.reduce((s, w) => s + w, 0);
  const byFrac = r.map((_, i) => i).sort((a, b) => (frac[b] ?? 0) - (frac[a] ?? 0) || a - b);
  for (const i of byFrac) {
    if (left <= 0) break;
    base[i] = (base[i] ?? 0) + 1;
    left--;
  }
  return base.map((b) => MIN_WEIGHT + b);
}
