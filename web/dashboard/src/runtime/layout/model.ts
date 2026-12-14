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

// decode is total: a document from the control plane is untrusted input. What cannot form a tree is
// left out, and normalise places its panes.

import type { WorkspaceCellDoc, WorkspacePaneDoc, WorkspaceStateV2 } from '@/api/types';
import { base64url, sha256 } from './sha256';

export type PaneDoc = WorkspacePaneDoc;
export type Dir = 'row' | 'column';

export interface LeafNode {
  kind: 'leaf';
  weight: number;
  pane: string | null;
}

export interface SplitNode {
  kind: 'split';
  weight: number;
  dir: Dir;
  children: TreeNode[];
}

export type TreeNode = LeafNode | SplitNode;

export interface Item {
  id: string;
  name?: string;
  root: TreeNode;
}

export interface Layout {
  workspaces: Item[];
  panes: PaneDoc[];
}

export const MAX_WORKSPACES = 20;
export const MAX_LEAVES = 8;
export const MAX_PANES = 50;
export const MAX_CELLS = 120;
export const MAX_CHILDREN = 8;
export const MIN_WEIGHT = 1000;
export const TOTAL_WEIGHT = 10000;
export const MAX_NAME_BYTES = 32;

// The only machine ID form the control plane mints.
export const MINTED_MACHINE = /^m_[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export const leaf = (pane: string | null, weight: number = TOTAL_WEIGHT): LeafNode => ({
  kind: 'leaf',
  weight,
  pane,
});

export const split = (dir: Dir, children: TreeNode[], weight: number = TOTAL_WEIGHT): SplitNode => ({
  kind: 'split',
  weight,
  dir,
  children,
});

export function leaves(n: TreeNode): LeafNode[] {
  if (n.kind === 'leaf') return [n];
  return n.children.flatMap(leaves);
}

export function panesOf(n: TreeNode): string[] {
  return leaves(n).flatMap((l) => (l.pane === null ? [] : [l.pane]));
}

export function workspaceOf(l: Layout, paneId: string): number {
  return l.workspaces.findIndex((w) => panesOf(w.root).includes(paneId));
}

// Every device must derive the same ID: the migration and normalise both name workspaces this way.
export function derivedId(x: string): string {
  return base64url(sha256(new TextEncoder().encode(`lem-workspace/1\n${x}`))).slice(0, 22);
}

export function freshId(seed: string, taken: ReadonlySet<string>): string {
  let id = derivedId(seed);
  for (let n = 2; taken.has(id); n++) id = derivedId(`${seed}#${n}`);
  return id;
}

export function encode(l: Layout): WorkspaceStateV2 {
  const cells: WorkspaceCellDoc[] = [];
  l.workspaces.forEach((w, wi) => {
    const start = cells.length;
    const walk = (n: TreeNode, parent: number | undefined): void => {
      const k = cells.length - start;
      cells.push({
        workspace: wi,
        ...(parent === undefined ? {} : { parent }),
        weight: n.weight,
        ...(n.kind === 'split' ? { split: n.dir } : n.pane === null ? {} : { pane: n.pane }),
      });
      if (n.kind === 'split') for (const c of n.children) walk(c, k);
    };
    walk(w.root, undefined);
  });
  return {
    v: 2,
    workspaces: l.workspaces.map((w) => (w.name === undefined ? { id: w.id } : { id: w.id, name: w.name })),
    panes: l.panes.map((p) => ({ ...p })),
    cells,
  };
}

export function decode(st: WorkspaceStateV2): Layout {
  const n = st.workspaces.length;
  const groups: WorkspaceCellDoc[][] = st.workspaces.map(() => []);
  for (const c of st.cells) {
    if (Number.isInteger(c.workspace) && c.workspace >= 0 && c.workspace < n) groups[c.workspace]?.push(c);
  }
  const workspaces = st.workspaces.map((w, i): Item => {
    const cells = groups[i] ?? [];
    const nodes: TreeNode[] = cells.map((c) =>
      c.split !== undefined ? split(c.split, [], c.weight) : leaf(c.pane ?? null, c.weight),
    );
    const inTree = cells.map((_, k) => k === 0);
    for (let k = 1; k < cells.length; k++) {
      const p = cells[k]?.parent;
      if (p === undefined || !Number.isInteger(p) || p < 0 || p >= k || !inTree[p]) continue;
      const parent = nodes[p];
      const node = nodes[k];
      if (parent?.kind !== 'split' || node === undefined) continue;
      parent.children.push(node);
      inTree[k] = true;
    }
    const root = nodes[0] ?? split('row', []);
    return { id: w.id, ...(w.name === undefined ? {} : { name: w.name }), root };
  });
  return { workspaces, panes: st.panes.map((p) => ({ ...p })) };
}

export function sameLayout(a: Layout, b: Layout): boolean {
  return JSON.stringify(encode(a)) === JSON.stringify(encode(b));
}

export function sameItem(a: Item, b: Item): boolean {
  return a.name === b.name && JSON.stringify(a.root) === JSON.stringify(b.root);
}

// The control plane's check, rule for rule: keep in step with internal/cp/workspace Check. Run
// before every write.

function treeRule(cells: WorkspaceCellDoc[], panes: ReadonlySet<string>, named: Map<string, number>): number {
  const kids = cells.map(() => 0);
  const sums = cells.map(() => 0);
  const path: number[] = [];
  let leafCount = 0;
  let empty = 0;
  for (const [k, c] of cells.entries()) {
    if (c.split !== undefined && c.pane !== undefined) return 4;
    if (k === 0) {
      if (c.parent !== undefined || c.weight !== TOTAL_WEIGHT) return 3;
    } else {
      const p = c.parent;
      if (p === undefined || p >= k || cells[p]?.split === undefined) return 3;
      while (path.length > 0 && path.at(-1) !== p) path.pop();
      if (path.length === 0) return 3;
      kids[p] = (kids[p] ?? 0) + 1;
      sums[p] = (sums[p] ?? 0) + c.weight;
      if (c.split !== undefined && c.split === cells[p]?.split) return 4;
    }
    path.push(k);
    if (c.split !== undefined) continue;
    leafCount++;
    if (c.pane === undefined) {
      empty++;
      continue;
    }
    if (!panes.has(c.pane)) return 6;
    named.set(c.pane, (named.get(c.pane) ?? 0) + 1);
  }
  for (const [k, c] of cells.entries()) {
    if (c.split === undefined) continue;
    const n = kids[k] ?? 0;
    if (n < 2 || n > MAX_CHILDREN || sums[k] !== TOTAL_WEIGHT) return 4;
  }
  return leafCount > MAX_LEAVES || empty > 1 ? 5 : 0;
}

// Rule numbers are the control plane's, as the shared wire vectors pin them.
export function checkRule(st: WorkspaceStateV2): number {
  const n = st.workspaces.length;
  const wsIds = new Set(st.workspaces.map((w) => w.id));
  if (wsIds.size !== n) return 1;
  const panes = new Set(st.panes.map((p) => p.id));
  if (panes.size !== st.panes.length) return 1;
  if (st.panes.some((p) => wsIds.has(p.id))) return 1;
  const starts: number[] = [];
  for (const [i, c] of st.cells.entries()) {
    if (c.workspace < starts.length - 1 || c.workspace > starts.length) return 2;
    if (c.workspace === starts.length) starts.push(i);
  }
  if (starts.length !== n) return 2;
  const named = new Map<string, number>();
  for (const [w, s] of starts.entries()) {
    const r = treeRule(st.cells.slice(s, starts[w + 1] ?? st.cells.length), panes, named);
    if (r !== 0) return r;
  }
  for (const p of st.panes) if (named.get(p.id) !== 1) return 6;
  return distinctPanes(st.panes) ? 0 : 7;
}

// One terminal, one share, one shared app (however many shares of it) per pane; own apps may
// repeat.
export function paneKeys(p: PaneDoc): string[] {
  const keys: string[] = [];
  if (p.kind === 'terminal') keys.push(`t\n${p.machine_id}\n${p.ref}`);
  if (p.share_id !== undefined) {
    keys.push(`s\n${p.share_id}`);
    if (p.kind === 'app') keys.push(`a\n${p.machine_id}\n${p.ref}`);
  }
  return keys;
}

export function distinctPanes(panes: readonly PaneDoc[]): boolean {
  const seen = new Set<string>();
  for (const p of panes) {
    for (const k of paneKeys(p)) {
      if (seen.has(k)) return false;
      seen.add(k);
    }
  }
  return true;
}

// UTF-8 bytes of a string (wire lengths are bytes).
export function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}
