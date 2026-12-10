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
 * The workspaces model of ADR-0015 (§3, §4.1): the user's workspaces, each a
 * split tree whose leaves show a pane (or are the workspace's one empty
 * pane), and the panes, each a view of one resource. In memory it is a tree;
 * on the wire it is version 2 of workspace_state, flat cells in pre-order
 * with parent references (§4.2): encode and decode go between the two.
 *
 * decode is total: any state the wire schema accepted decodes, however it
 * breaks §4.3's rules (a document from the control plane is untrusted
 * input). What it cannot express as a tree (a cell on a workspace past the
 * last, a parent ahead of its child, a parent that is a leaf, a second root)
 * is left out of every tree, so the panes those leaves named are in no leaf,
 * and normalise (normalise.ts) places them. check is the control plane's
 * own check (internal/cp/workspace Check), rule for rule: the dashboard runs
 * it before every write.
 */

import type { WorkspaceCellDoc, WorkspacePaneDoc, WorkspaceStateV2 } from '@/api/types';
import { base64url, sha256 } from './sha256';

export type PaneDoc = WorkspacePaneDoc;
export type Dir = 'row' | 'column';

/** A pane's place: the pane it shows, or null for the empty pane. */
export interface LeafNode {
  kind: 'leaf';
  /** The cell's weight within its parent (10000 for a root). */
  weight: number;
  pane: string | null;
}

export interface SplitNode {
  kind: 'split';
  weight: number;
  /** row: children left to right; column: top to bottom. */
  dir: Dir;
  children: TreeNode[];
}

export type TreeNode = LeafNode | SplitNode;

/** One workspace: its own ID, the name the user gave it, its tree. */
export interface Item {
  id: string;
  name?: string;
  root: TreeNode;
}

/** The document as a structure: every workspace in order, and the panes. */
export interface Layout {
  workspaces: Item[];
  panes: PaneDoc[];
}

/** §4.8 and §4.2: the caps. */
export const MAX_WORKSPACES = 20;
export const MAX_LEAVES = 8;
export const MAX_PANES = 50;
export const MAX_CELLS = 120;
export const MAX_CHILDREN = 8;
export const MIN_WEIGHT = 1000;
export const TOTAL_WEIGHT = 10000;
export const MAX_NAME_BYTES = 32;

/** The only machine ID form the control plane mints (§4.2, the schema's machine_id). */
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

/** The leaves of a tree, in pre-order. */
export function leaves(n: TreeNode): LeafNode[] {
  if (n.kind === 'leaf') return [n];
  return n.children.flatMap(leaves);
}

/** The panes a tree shows, in pre-order. */
export function panesOf(n: TreeNode): string[] {
  return leaves(n).flatMap((l) => (l.pane === null ? [] : [l.pane]));
}

/** The workspace showing a pane, or -1. */
export function workspaceOf(l: Layout, paneId: string): number {
  return l.workspaces.findIndex((w) => panesOf(w.root).includes(paneId));
}

/**
 * w(x) of §4.5: the first 22 characters of base64url(SHA-256("lem-workspace/1"
 * LF x)). The migration names a workspace by its first tab's ID (x), and
 * normalise names the workspaces it makes the same way.
 */
export function derivedId(x: string): string {
  return base64url(sha256(new TextEncoder().encode(`lem-workspace/1\n${x}`))).slice(0, 22);
}

/** derivedId(seed), or of seed#2, seed#3, … until it is none of `taken`. */
export function freshId(seed: string, taken: ReadonlySet<string>): string {
  let id = derivedId(seed);
  for (let n = 2; taken.has(id); n++) id = derivedId(`${seed}#${n}`);
  return id;
}

/** The wire's version 2: cells by workspace, then pre-order (§4.2). */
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

/**
 * The tree of a version-2 state, for any state the schema accepted. Cells go
 * to their workspace in document order (a parent is a position among its own
 * workspace's cells, §4.2); the first is the root, whatever parent and weight
 * it names; a later cell hangs under its parent if that comes before it, is
 * a split and is itself in the tree, else it and everything under it is left
 * out. A cell with both split and pane is a split: the pane it names is in no
 * leaf. A workspace with no cell gets a split of no child, which has no leaf.
 */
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

/** Whether two layouts encode alike. */
export function sameLayout(a: Layout, b: Layout): boolean {
  return JSON.stringify(encode(a)) === JSON.stringify(encode(b));
}

/** Whether two workspaces are alike: name, tree and weights (§4.6). */
export function sameItem(a: Item, b: Item): boolean {
  return a.name === b.name && JSON.stringify(a.root) === JSON.stringify(b.root);
}

// ---- The control plane's check (§4.3), rule for rule -------------------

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

/**
 * 0 when a version-2 state passes §4.3's rules, else the number of the first
 * rule that refuses it, in the control plane's order (the shared vectors,
 * protocol/vectors/wire/workspace-v2.json, say which). The schema's own
 * limits are the wire's (api/wire.ts) and are checked there.
 */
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
  const terminals = new Set<string>();
  const shares = new Set<string>();
  for (const p of st.panes) {
    if (p.kind === 'terminal') {
      const k = `${p.machine_id}\n${p.ref}`;
      if (terminals.has(k)) return 7;
      terminals.add(k);
    }
    if (p.share_id !== undefined) {
      if (shares.has(p.share_id)) return 7;
      shares.add(p.share_id);
    }
  }
  return 0;
}

/**
 * The keys a pane may not share with another pane (§3.3, §4.3 rule 7): one
 * terminal shows in one pane; one share in one pane; and, beyond the control
 * plane's rule 7, one shared app in one pane however many shares of it the
 * user holds (by resource, not by share: implementation notes §2 (c)). The
 * user's own apps may be duplicated.
 */
export function paneKeys(p: PaneDoc): string[] {
  const keys: string[] = [];
  if (p.kind === 'terminal') keys.push(`t\n${p.machine_id}\n${p.ref}`);
  if (p.share_id !== undefined) {
    keys.push(`s\n${p.share_id}`);
    if (p.kind === 'app') keys.push(`a\n${p.machine_id}\n${p.ref}`);
  }
  return keys;
}

/** Whether no two panes share a key (paneKeys): the dashboard's rule 7. */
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

/** UTF-8 bytes of a string (wire lengths are bytes, §4.2). */
export function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}
