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
 * The edits of ADR-0015 (§3.5, §4.7, §4.8) as pure functions of the model,
 * for the tiling controls of step 3 and after: create, rename, close and
 * reorder a workspace; open a resource; duplicate an own app; split, close,
 * move and swap a pane; resize a split by weight. Each refuses what §4.8
 * refuses (and says why), so no edit needs normalise's overflow branch, and
 * each ends in normalise, so what it gives always passes the control
 * plane's checks (§4.4: no sequence of edits reaches the refused-write
 * banner).
 *
 * A pane is named by its ID; the empty pane by its workspace (there is at
 * most one); a split by its path, the child indices from the root.
 */

import { validateType } from '@lem/runtime/lem-wire.js';
import { SCHEMA } from '@/api/wire';
import {
  MAX_CHILDREN,
  MAX_LEAVES,
  MAX_NAME_BYTES,
  MAX_PANES,
  MAX_WORKSPACES,
  MIN_WEIGHT,
  TOTAL_WEIGHT,
  leaf,
  leaves,
  paneKeys,
  panesOf,
  split,
  utf8Bytes,
  workspaceOf,
  type Dir,
  type Item,
  type Layout,
  type PaneDoc,
  type TreeNode,
} from './model';
import { normalise, pruneLeaves, share } from './normalise';

/**
 *   workspaces  20 workspaces already (New workspace is disabled)
 *   panes       50 panes already (today's notice)
 *   leaves      the workspace has 8 leaves (Split is disabled)
 *   empty       the workspace has its empty pane (Split is disabled)
 *   duplicate   only the user's own app may be in two panes (§3.3)
 *   name        not a name the wire takes (32 bytes of text at most)
 *   weights     not 2..8 weights of at least 1000 summing to 10000
 *   missing     no such workspace, pane or split
 */
export type Refusal =
  | 'workspaces'
  | 'panes'
  | 'leaves'
  | 'empty'
  | 'duplicate'
  | 'name'
  | 'weights'
  | 'missing';

export type Edit = { ok: true; layout: Layout } | { ok: false; why: Refusal };

const done = (before: Layout, after: Layout): Edit => ({ ok: true, layout: normalise(after, before).layout });
const no = (why: Refusal): Edit => ({ ok: false, why });

const indexOf = (l: Layout, id: string): number => l.workspaces.findIndex((w) => w.id === id);

/** Whether a workspace may be split: fewer than 8 leaves, and no empty pane. */
export function canSplit(w: Item): Refusal | null {
  const ls = leaves(w.root);
  if (ls.length >= MAX_LEAVES) return 'leaves';
  if (ls.some((x) => x.pane === null)) return 'empty';
  return null;
}

/** New workspace: after `after` (a workspace ID; first if null), holding the empty pane. */
export function createWorkspace(l: Layout, id: string, after: string | null): Edit {
  if (l.workspaces.length >= MAX_WORKSPACES) return no('workspaces');
  if (l.workspaces.some((w) => w.id === id) || l.panes.some((p) => p.id === id)) return no('missing');
  const at = after === null ? 0 : indexOf(l, after) + 1;
  const workspaces = [...l.workspaces];
  workspaces.splice(at, 0, { id, root: leaf(null) });
  return done(l, { ...l, workspaces });
}

/** Rename: '' names it after its panes again (§3.5). At most 32 bytes of text. */
export function renameWorkspace(l: Layout, id: string, name: string): Edit {
  const i = indexOf(l, id);
  const w = l.workspaces[i];
  if (w === undefined) return no('missing');
  if (name !== '') {
    if (utf8Bytes(name) > MAX_NAME_BYTES) return no('name');
    try {
      validateType(SCHEMA, 'workspace_item', { id, name });
    } catch {
      return no('name');
    }
  }
  const next: Item = { id: w.id, root: w.root, ...(name === '' ? {} : { name }) };
  return done(l, { ...l, workspaces: l.workspaces.map((x, j) => (j === i ? next : x)) });
}

/** Close workspace: its panes close with it. The only one keeps the empty pane (Close all panes). */
export function closeWorkspace(l: Layout, id: string): Edit {
  const w = l.workspaces[indexOf(l, id)];
  if (w === undefined) return no('missing');
  const gone = new Set(panesOf(w.root));
  const panes = l.panes.filter((p) => !gone.has(p.id));
  if (l.workspaces.length === 1) return done(l, { panes, workspaces: [{ ...w, root: leaf(null) }] });
  return done(l, { panes, workspaces: l.workspaces.filter((x) => x.id !== id) });
}

/** Moves a workspace to position `to` in the strip. */
export function moveWorkspace(l: Layout, id: string, to: number): Edit {
  const i = indexOf(l, id);
  const w = l.workspaces[i];
  if (w === undefined) return no('missing');
  const workspaces = l.workspaces.filter((x) => x.id !== id);
  workspaces.splice(Math.max(0, Math.min(to, workspaces.length)), 0, w);
  return done(l, { ...l, workspaces });
}

/** The pane already showing `p`'s resource, by §3.3's rule: a terminal, a
 * shared resource, or the same own app (an open shows it, Duplicate makes another). */
export function paneFor(l: Layout, p: Omit<PaneDoc, 'id'>): PaneDoc | undefined {
  const probe = { ...p, id: '' } as PaneDoc;
  const keys = new Set(paneKeys(probe));
  return l.panes.find(
    (x) =>
      paneKeys(x).some((k) => keys.has(k)) ||
      (x.kind === p.kind && x.machine_id === p.machine_id && x.ref === p.ref && x.share_id === p.share_id),
  );
}

export type Opened =
  | { ok: true; layout: Layout; pane: string; workspace: string }
  | { ok: false; why: Refusal };

/**
 * Opens a resource (§4.7, O-7): its pane if it has one; else a new pane that
 * fills `into`'s empty pane if it has one, else a new workspace (named
 * `newWorkspace`) after `into`. Refused at 50 panes, or at 20 workspaces when
 * one is needed.
 */
export function openPane(l: Layout, p: PaneDoc, into: string, newWorkspace: string): Opened {
  const had = paneFor(l, p);
  if (had !== undefined) {
    const w = l.workspaces[workspaceOf(l, had.id)];
    return { ok: true, layout: l, pane: had.id, workspace: w?.id ?? into };
  }
  return place(l, p, into, newWorkspace);
}

/** Duplicate (today's + on an app): another pane on the user's own app. */
export function duplicatePane(
  l: Layout,
  paneId: string,
  id: string,
  into: string,
  newWorkspace: string,
): Opened {
  const p = l.panes.find((x) => x.id === paneId);
  if (p === undefined) return { ok: false, why: 'missing' };
  if (p.kind !== 'app' || p.share_id !== undefined) return { ok: false, why: 'duplicate' };
  return place(l, { ...p, id }, into, newWorkspace);
}

function place(l: Layout, p: PaneDoc, into: string, newWorkspace: string): Opened {
  if (l.panes.length >= MAX_PANES) return { ok: false, why: 'panes' };
  if (l.panes.some((x) => x.id === p.id) || l.workspaces.some((w) => w.id === p.id))
    return { ok: false, why: 'missing' };
  const i = indexOf(l, into);
  const w = l.workspaces[i];
  if (w === undefined) return { ok: false, why: 'missing' };
  const panes = [...l.panes, p];
  if (leaves(w.root).some((x) => x.pane === null)) {
    let filled = false;
    const root = mapLeaves(w.root, (x) => {
      if (filled || x.pane !== null) return x;
      filled = true;
      return { ...x, pane: p.id };
    });
    const layout = normalise(
      { panes, workspaces: l.workspaces.map((x, j) => (j === i ? { ...x, root } : x)) },
      l,
    ).layout;
    return { ok: true, layout, pane: p.id, workspace: w.id };
  }
  if (l.workspaces.length >= MAX_WORKSPACES) return { ok: false, why: 'workspaces' };
  if (l.workspaces.some((x) => x.id === newWorkspace) || panes.some((x) => x.id === newWorkspace))
    return { ok: false, why: 'missing' };
  const workspaces = [...l.workspaces];
  workspaces.splice(i + 1, 0, { id: newWorkspace, root: leaf(p.id) });
  return {
    ok: true,
    layout: normalise({ panes, workspaces }, l).layout,
    pane: p.id,
    workspace: newWorkspace,
  };
}

export type Side = 'left' | 'right' | 'top' | 'bottom';
const dirOf = (s: Side): Dir => (s === 'left' || s === 'right' ? 'row' : 'column');
const before = (s: Side): boolean => s === 'left' || s === 'top';

/**
 * Split: an empty pane beside `paneId` on `side`, halving its place. Refused
 * at 8 leaves and while the workspace has its empty pane (§4.8).
 */
export function splitPane(l: Layout, paneId: string, side: Side): Edit {
  const i = workspaceOf(l, paneId);
  const w = l.workspaces[i];
  if (w === undefined) return no('missing');
  const why = canSplit(w);
  if (why !== null) return no(why);
  const root = besideLeaf(w.root, paneId, null, side);
  return done(l, { ...l, workspaces: l.workspaces.map((x, j) => (j === i ? { ...x, root } : x)) });
}

/** Close a pane: its leaf goes, and the split it was in closes up. A
 * workspace left with no leaf goes, unless it is the only one (§4.4 step 3). */
export function closePane(l: Layout, paneId: string): Edit {
  if (!l.panes.some((p) => p.id === paneId)) return no('missing');
  return done(l, {
    panes: l.panes.filter((p) => p.id !== paneId),
    workspaces: l.workspaces.map((w) => ({ ...w, root: pruneLeaves(w.root, (x) => x.pane !== paneId) })),
  });
}

/** Close a workspace's empty pane. */
export function closeEmpty(l: Layout, workspace: string): Edit {
  const i = indexOf(l, workspace);
  const w = l.workspaces[i];
  if (w === undefined || !leaves(w.root).some((x) => x.pane === null)) return no('missing');
  const root = pruneLeaves(w.root, (x) => x.pane !== null);
  return done(l, { ...l, workspaces: l.workspaces.map((x, j) => (j === i ? { ...x, root } : x)) });
}

/**
 * Move a pane: to another workspace (as a child of its root, a leaf root
 * becoming a row), or beside a pane on one of its sides (the drop on an
 * edge). Refused when the target workspace has 8 leaves.
 */
export function movePane(
  l: Layout,
  paneId: string,
  to: { workspace: string } | { beside: string; side: Side },
): Edit {
  const from = workspaceOf(l, paneId);
  if (from < 0) return no('missing');
  const target = 'workspace' in to ? indexOf(l, to.workspace) : workspaceOf(l, to.beside);
  const t = l.workspaces[target];
  if (t === undefined || ('beside' in to && to.beside === paneId)) return no('missing');
  if (target !== from && leaves(t.root).length >= MAX_LEAVES) return no('leaves');
  const lifted = l.workspaces.map((w) => ({ ...w, root: pruneLeaves(w.root, (x) => x.pane !== paneId) }));
  const tw = lifted[target];
  if (tw === undefined) return no('missing');
  let root: TreeNode;
  if ('beside' in to) root = besideLeaf(tw.root, to.beside, paneId, to.side);
  else if (tw.root.kind === 'leaf' || tw.root.children.length === 0)
    root =
      tw.root.kind === 'leaf'
        ? split('row', [{ ...tw.root, weight: 5000 }, leaf(paneId, 5000)])
        : leaf(paneId);
  else if (tw.root.children.length >= MAX_CHILDREN) return no('leaves');
  else
    root = {
      ...tw.root,
      children: [...tw.root.children, leaf(paneId, TOTAL_WEIGHT / tw.root.children.length)],
    };
  return done(l, { ...l, workspaces: lifted.map((w, j) => (j === target ? { ...w, root } : w)) });
}

/** Swap two panes' places (the drop on a pane's centre), in any workspaces. */
export function swapPanes(l: Layout, a: string, b: string): Edit {
  if (workspaceOf(l, a) < 0 || workspaceOf(l, b) < 0 || a === b) return no('missing');
  const swap = (x: { pane: string | null }) => (x.pane === a ? b : x.pane === b ? a : x.pane);
  return done(l, {
    ...l,
    workspaces: l.workspaces.map((w) => ({
      ...w,
      root: mapLeaves(w.root, (x) => ({ ...x, pane: swap(x) })),
    })),
  });
}

/** Resize: the split at `path` in `workspace` gets `weights` (the divider's
 * release, §5.2): 2 to 8 of them, one per child, each at least 1000, summing to 10000. */
export function resizeSplit(l: Layout, workspace: string, path: number[], weights: number[]): Edit {
  const i = indexOf(l, workspace);
  const w = l.workspaces[i];
  if (w === undefined) return no('missing');
  const node = at(w.root, path);
  if (node?.kind !== 'split') return no('missing');
  if (
    weights.length !== node.children.length ||
    !weights.every((x) => Number.isInteger(x) && x >= MIN_WEIGHT) ||
    weights.reduce((s, x) => s + x, 0) !== TOTAL_WEIGHT
  )
    return no('weights');
  const root = replaceAt(w.root, path, {
    ...node,
    children: node.children.map((c, k) => ({ ...c, weight: weights[k] ?? c.weight })),
  });
  return done(l, { ...l, workspaces: l.workspaces.map((x, j) => (j === i ? { ...x, root } : x)) });
}

/** The node at `path` (child indices from the root). */
export function at(root: TreeNode, path: number[]): TreeNode | undefined {
  let n: TreeNode | undefined = root;
  for (const k of path) n = n?.kind === 'split' ? n.children[k] : undefined;
  return n;
}

function replaceAt(root: TreeNode, path: number[], node: TreeNode): TreeNode {
  if (path.length === 0) return node;
  if (root.kind !== 'split') return root;
  const [k, ...rest] = path;
  return { ...root, children: root.children.map((c, i) => (i === k ? replaceAt(c, rest, node) : c)) };
}

function mapLeaves(n: TreeNode, f: (x: TreeNode & { kind: 'leaf' }) => TreeNode): TreeNode {
  return n.kind === 'leaf' ? f(n) : { ...n, children: n.children.map((c) => mapLeaves(c, f)) };
}

/**
 * A leaf's key in a workspace: its pane's ID, or '' for the empty pane (at
 * most one per workspace, §4.4), as the tiling view names its leaves.
 */
export const keyOf = (x: { pane: string | null }): string => x.pane ?? '';

/** The share of the whole edge a pane dropped on a workspace's outer edge
 * gets (step 3's edge drop: the implementer's reading, 30 %). */
export const EDGE_WEIGHT = 3000;

/**
 * Along a workspace's outer edge: `paneId` (from any workspace) spans its
 * full height (left, right) or width (top, bottom), EDGE_WEIGHT of it, and
 * the rest of the tree the remainder. Not in ADR-0015 §5.2 as first
 * written; added with step 3 (§5.2, amended). Refused when the workspace has
 * 8 leaves and the pane is not one of them, or when it is the pane's only
 * leaf (nothing to span beside).
 */
export function moveToEdge(l: Layout, paneId: string, workspace: string, side: Side): Edit {
  const from = workspaceOf(l, paneId);
  const target = indexOf(l, workspace);
  const t = l.workspaces[target];
  if (from < 0 || t === undefined) return no('missing');
  if (target !== from && leaves(t.root).length >= MAX_LEAVES) return no('leaves');
  const lifted = l.workspaces.map((w) => ({ ...w, root: pruneLeaves(w.root, (x) => x.pane !== paneId) }));
  const rest = lifted[target]?.root;
  if (rest === undefined || leaves(rest).length === 0) return no('missing');
  const mine = leaf(paneId, EDGE_WEIGHT);
  const other: TreeNode = { ...rest, weight: TOTAL_WEIGHT - EDGE_WEIGHT };
  const root = split(dirOf(side), before(side) ? [mine, other] : [other, mine]);
  return done(l, { ...l, workspaces: lifted.map((w, j) => (j === target ? { ...w, root } : w)) });
}

/**
 * Beside a leaf of `workspace` by key ('' its empty pane) on `side`: the drop
 * on a pane's edge. `paneId` may come from any workspace; refused when the
 * workspace has 8 leaves and it is not one of them, or onto itself.
 */
export function moveBeside(l: Layout, paneId: string, workspace: string, key: string, side: Side): Edit {
  const from = workspaceOf(l, paneId);
  const target = indexOf(l, workspace);
  const t = l.workspaces[target];
  if (from < 0 || t === undefined || key === paneId) return no('missing');
  if (!leaves(t.root).some((x) => keyOf(x) === key)) return no('missing');
  if (target !== from && leaves(t.root).length >= MAX_LEAVES) return no('leaves');
  const lifted = l.workspaces.map((w) => ({ ...w, root: pruneLeaves(w.root, (x) => x.pane !== paneId) }));
  const tw = lifted[target];
  if (tw === undefined) return no('missing');
  const root = besideLeaf(tw.root, key === '' ? null : key, paneId, side);
  return done(l, { ...l, workspaces: lifted.map((w, j) => (j === target ? { ...w, root } : w)) });
}

/**
 * `p` in the place of the pane `oldId`: its leaf, its position among the
 * panes; the old pane gone. A share's pane that gives way to another share of
 * the same resource (review of #302, V-S3-1): one pane per shared resource,
 * where the user had it.
 */
export function replacePane(l: Layout, oldId: string, p: PaneDoc): Edit {
  const at = l.panes.findIndex((x) => x.id === oldId);
  if (at < 0 || workspaceOf(l, oldId) < 0) return no('missing');
  if (l.panes.some((x) => x.id === p.id) || l.workspaces.some((w) => w.id === p.id)) return no('missing');
  return done(l, {
    panes: l.panes.map((x, i) => (i === at ? p : x)),
    workspaces: l.workspaces.map((w) => ({
      ...w,
      root: mapLeaves(w.root, (x) => (x.pane === oldId ? { ...x, pane: p.id } : x)),
    })),
  });
}

/** The path of the split holding the leaf `key` ('' the empty pane) in
 * `root`, and how many children it has; null for a root leaf. */
export function parentOf(root: TreeNode, key: string): { path: number[]; n: number } | null {
  const walk = (n: TreeNode, path: number[]): { path: number[]; n: number } | null => {
    if (n.kind === 'leaf') return null;
    for (const [i, c] of n.children.entries()) {
      if (c.kind === 'leaf' && keyOf(c) === key) return { path, n: n.children.length };
      const r = walk(c, [...path, i]);
      if (r !== null) return r;
    }
    return null;
  };
  return walk(root, []);
}

/** Even sizes: the split holding `key` in `workspace` gets equal weights
 * (the pane menu's Even sizes; no double click anywhere, §5.2). */
export function evenSizes(l: Layout, workspace: string, key: string): Edit {
  const w = l.workspaces[indexOf(l, workspace)];
  const p = w === undefined ? null : parentOf(w.root, key);
  if (p === null) return no('missing');
  return resizeSplit(l, workspace, p.path, share(Array.from({ length: p.n }, () => 1)));
}

/** Swap two leaves of one workspace by key ('' the empty pane): the drop on
 * a pane's centre, and Move left, right, up, down onto a neighbour. */
export function swapLeaves(l: Layout, workspace: string, a: string, b: string): Edit {
  const i = indexOf(l, workspace);
  const w = l.workspaces[i];
  if (w === undefined || a === b) return no('missing');
  const keys = leaves(w.root).map(keyOf);
  if (!keys.includes(a) || !keys.includes(b)) return no('missing');
  const as = (k: string): string | null => (k === '' ? null : k);
  const root = mapLeaves(w.root, (x) => {
    const k = keyOf(x);
    return k === a ? { ...x, pane: as(b) } : k === b ? { ...x, pane: as(a) } : x;
  });
  return done(l, { ...l, workspaces: l.workspaces.map((x, j) => (j === i ? { ...x, root } : x)) });
}

/** `paneId` (from any workspace) into `workspace`'s empty pane: the drop on
 * the empty pane, and a move to a workspace that has one. */
export function fillEmpty(l: Layout, paneId: string, workspace: string): Edit {
  const target = indexOf(l, workspace);
  const t = l.workspaces[target];
  if (workspaceOf(l, paneId) < 0 || t === undefined) return no('missing');
  if (!leaves(t.root).some((x) => x.pane === null)) return no('missing');
  const lifted = l.workspaces.map((w) => ({ ...w, root: pruneLeaves(w.root, (x) => x.pane !== paneId) }));
  const tw = lifted[target];
  if (tw === undefined) return no('missing');
  const root = mapLeaves(tw.root, (x) => (x.pane === null ? { ...x, pane: paneId } : x));
  return done(l, { ...l, workspaces: lifted.map((w, j) => (j === target ? { ...w, root } : w)) });
}

/**
 * A new pane placed where a drop put it (a resource dragged in, §4.7): beside
 * the leaf `beside` ('' the empty pane) on `side`, or along `workspace`'s
 * outer `edge`. Refused at 50 panes or when the workspace has 8 leaves; the
 * caller then opens it as an open does.
 */
export function insertPane(
  l: Layout,
  p: PaneDoc,
  to: { beside: string; side: Side } | { edge: Side; workspace: string },
): Edit {
  if (l.panes.length >= MAX_PANES) return no('panes');
  if (l.panes.some((x) => x.id === p.id) || l.workspaces.some((w) => w.id === p.id)) return no('missing');
  const i =
    'edge' in to
      ? indexOf(l, to.workspace)
      : l.workspaces.findIndex((w) => leaves(w.root).some((x) => keyOf(x) === to.beside));
  const w = l.workspaces[i];
  if (w === undefined) return no('missing');
  if (leaves(w.root).length >= MAX_LEAVES) return no('leaves');
  const root =
    'edge' in to
      ? split(
          dirOf(to.edge),
          before(to.edge)
            ? [leaf(p.id, EDGE_WEIGHT), { ...w.root, weight: TOTAL_WEIGHT - EDGE_WEIGHT }]
            : [{ ...w.root, weight: TOTAL_WEIGHT - EDGE_WEIGHT }, leaf(p.id, EDGE_WEIGHT)],
        )
      : besideLeaf(w.root, to.beside === '' ? null : to.beside, p.id, to.side);
  return done(l, {
    panes: [...l.panes, p],
    workspaces: l.workspaces.map((x, j) => (j === i ? { ...x, root } : x)),
  });
}

/** `pane` (null: the empty pane) beside the leaf of `target` (null: the
 * empty pane) on `side`: within its parent when that runs the same way, else
 * in a new split of the two in its place; the target's share halved between
 * them. */
function besideLeaf(root: TreeNode, target: string | null, pane: string | null, side: Side): TreeNode {
  const dir = dirOf(side);
  const walk = (n: TreeNode): TreeNode => {
    if (n.kind === 'leaf') {
      if (n.pane !== target) return n;
      const pair = before(side)
        ? [leaf(pane, 5000), { ...n, weight: 5000 }]
        : [{ ...n, weight: 5000 }, leaf(pane, 5000)];
      return split(dir, pair, n.weight);
    }
    const children: TreeNode[] = [];
    for (const c of n.children) {
      if (n.dir === dir && c.kind === 'leaf' && c.pane === target) {
        const half = c.weight / 2;
        const pair = [leaf(pane, half), { ...c, weight: half }];
        children.push(...(before(side) ? pair : pair.reverse()));
      } else children.push(walk(c));
    }
    return { ...n, children };
  };
  return walk(root);
}
