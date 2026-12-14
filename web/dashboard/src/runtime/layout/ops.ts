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

// Each edit refuses what the caps refuse and ends in normalise, so no edit reaches normalise's
// overflow branch or the refused-write banner.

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

export type Refusal =
  'workspaces' | 'panes' | 'leaves' | 'empty' | 'duplicate' | 'name' | 'weights' | 'missing';

export type Edit = { ok: true; layout: Layout } | { ok: false; why: Refusal };

const done = (before: Layout, after: Layout): Edit => ({ ok: true, layout: normalise(after, before).layout });
const no = (why: Refusal): Edit => ({ ok: false, why });

const indexOf = (l: Layout, id: string): number => l.workspaces.findIndex((w) => w.id === id);

export function canSplit(w: Item): Refusal | null {
  const ls = leaves(w.root);
  if (ls.length >= MAX_LEAVES) return 'leaves';
  if (ls.some((x) => x.pane === null)) return 'empty';
  return null;
}

export function createWorkspace(l: Layout, id: string, after: string | null): Edit {
  if (l.workspaces.length >= MAX_WORKSPACES) return no('workspaces');
  if (l.workspaces.some((w) => w.id === id) || l.panes.some((p) => p.id === id)) return no('missing');
  const at = after === null ? 0 : indexOf(l, after) + 1;
  const workspaces = [...l.workspaces];
  workspaces.splice(at, 0, { id, root: leaf(null) });
  return done(l, { ...l, workspaces });
}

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

export function closeWorkspace(l: Layout, id: string): Edit {
  const w = l.workspaces[indexOf(l, id)];
  if (w === undefined) return no('missing');
  const gone = new Set(panesOf(w.root));
  const panes = l.panes.filter((p) => !gone.has(p.id));
  if (l.workspaces.length === 1) return done(l, { panes, workspaces: [{ ...w, root: leaf(null) }] });
  return done(l, { panes, workspaces: l.workspaces.filter((x) => x.id !== id) });
}

export function moveWorkspace(l: Layout, id: string, to: number): Edit {
  const i = indexOf(l, id);
  const w = l.workspaces[i];
  if (w === undefined) return no('missing');
  const workspaces = l.workspaces.filter((x) => x.id !== id);
  workspaces.splice(Math.max(0, Math.min(to, workspaces.length)), 0, w);
  return done(l, { ...l, workspaces });
}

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
  { ok: true; layout: Layout; pane: string; workspace: string } | { ok: false; why: Refusal };

export function openPane(l: Layout, p: PaneDoc, into: string, newWorkspace: string): Opened {
  const had = paneFor(l, p);
  if (had !== undefined) {
    const w = l.workspaces[workspaceOf(l, had.id)];
    return { ok: true, layout: l, pane: had.id, workspace: w?.id ?? into };
  }
  return place(l, p, into, newWorkspace);
}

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

export function splitPane(l: Layout, paneId: string, side: Side): Edit {
  const i = workspaceOf(l, paneId);
  const w = l.workspaces[i];
  if (w === undefined) return no('missing');
  const why = canSplit(w);
  if (why !== null) return no(why);
  const root = besideLeaf(w.root, paneId, null, side);
  return done(l, { ...l, workspaces: l.workspaces.map((x, j) => (j === i ? { ...x, root } : x)) });
}

export function closePane(l: Layout, paneId: string): Edit {
  if (!l.panes.some((p) => p.id === paneId)) return no('missing');
  return done(l, {
    panes: l.panes.filter((p) => p.id !== paneId),
    workspaces: l.workspaces.map((w) => ({ ...w, root: pruneLeaves(w.root, (x) => x.pane !== paneId) })),
  });
}

export function closeEmpty(l: Layout, workspace: string): Edit {
  const i = indexOf(l, workspace);
  const w = l.workspaces[i];
  if (w === undefined || !leaves(w.root).some((x) => x.pane === null)) return no('missing');
  const root = pruneLeaves(w.root, (x) => x.pane !== null);
  return done(l, { ...l, workspaces: l.workspaces.map((x, j) => (j === i ? { ...x, root } : x)) });
}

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

export const keyOf = (x: { pane: string | null }): string => x.pane ?? '';

export const EDGE_WEIGHT = 3000;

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

export function evenSizes(l: Layout, workspace: string, key: string): Edit {
  const w = l.workspaces[indexOf(l, workspace)];
  const p = w === undefined ? null : parentOf(w.root, key);
  if (p === null) return no('missing');
  return resizeSplit(l, workspace, p.path, share(Array.from({ length: p.n }, () => 1)));
}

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
