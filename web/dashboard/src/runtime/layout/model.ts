// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// decode is total: a document from the control plane is untrusted input. What cannot form a tree is
// left out, and normalise places its panes.

import type { WorkspaceCellDoc, WorkspacePaneDoc, WorkspaceStateV2 } from '@/api/types';
import { base64url, sha256 } from './sha256';

// homes: the workspaces that have the pane, live in the first and the rest by how recently it was
// live there. Absent for a pane in one.
export type PaneDoc = WorkspacePaneDoc & { homes?: string[] };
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

export const holds = (w: Item, paneId: string): boolean => panesOf(w.root).includes(paneId);

// Where the pane is live.
export function workspaceOf(l: Layout, paneId: string): number {
  const live = l.panes.find((p) => p.id === paneId)?.homes?.[0];
  return l.workspaces.findIndex((w) => (live === undefined ? holds(w, paneId) : w.id === live));
}

export function homesOf(l: Layout, p: PaneDoc): string[] {
  return p.homes ?? l.workspaces.filter((w) => holds(w, p.id)).map((w) => w.id);
}

export function withHomes(p: PaneDoc, homes: readonly string[]): PaneDoc {
  const next = { ...p };
  delete next.homes;
  return homes.length > 1 ? { ...next, homes: [...homes] } : next;
}

export const paneCount = (l: Layout): number => l.panes.reduce((n, p) => n + (p.homes?.length ?? 1), 0);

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
  const homes = new Map(l.panes.map((p) => [p.id, p.homes]));
  const shown = (pane: string, workspace: string): Pick<WorkspaceCellDoc, 'pane' | 'away'> => {
    const away = homes.get(pane)?.indexOf(workspace) ?? 0;
    return away > 0 ? { pane, away } : { pane };
  };
  l.workspaces.forEach((w, wi) => {
    const start = cells.length;
    const walk = (n: TreeNode, parent: number | undefined): void => {
      const k = cells.length - start;
      cells.push({
        workspace: wi,
        ...(parent === undefined ? {} : { parent }),
        weight: n.weight,
        ...(n.kind === 'split' ? { split: n.dir } : n.pane === null ? {} : shown(n.pane, w.id)),
      });
      if (n.kind === 'split') for (const c of n.children) walk(c, k);
    };
    walk(w.root, undefined);
  });
  return {
    v: 2,
    workspaces: l.workspaces.map((w) => (w.name === undefined ? { id: w.id } : { id: w.id, name: w.name })),
    panes: l.panes.map((p) => withHomes(p, [])),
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
  const leavesOf = (id: string) => st.cells.filter((c) => c.pane === id && c.split === undefined);
  const panes = st.panes.map((p): PaneDoc => {
    const at = leavesOf(p.id);
    if (at.every((c) => c.away === undefined)) return { ...p };
    const order = [...at].sort((a, b) => (a.away ?? 0) - (b.away ?? 0));
    return withHomes(p, [...new Set(order.flatMap((c) => st.workspaces[c.workspace]?.id ?? []))]);
  });
  return { workspaces, panes };
}

export function sameLayout(a: Layout, b: Layout): boolean {
  const whole = (l: Layout) => JSON.stringify([encode(l), l.panes.map((p) => p.homes)]);
  return whole(a) === whole(b);
}

export function sameItem(a: Item, b: Item): boolean {
  return a.name === b.name && JSON.stringify(a.root) === JSON.stringify(b.root);
}

// The control plane's check, rule for rule: keep in step with internal/cp/workspace Check. Run
// before every write.

function placesHold(at: readonly WorkspaceCellDoc[]): boolean {
  const order = at.map((c) => c.away ?? 0).sort((a, b) => a - b);
  return (
    at.length > 0 &&
    order.every((away, i) => away === i) &&
    new Set(at.map((c) => c.workspace)).size === at.length
  );
}

function treeRule(
  cells: WorkspaceCellDoc[],
  panes: ReadonlySet<string>,
  shown: Map<string, WorkspaceCellDoc[]>,
): number {
  const kids = cells.map(() => 0);
  const sums = cells.map(() => 0);
  const path: number[] = [];
  let leafCount = 0;
  let empty = 0;
  for (const [k, c] of cells.entries()) {
    if (c.split !== undefined && (c.pane !== undefined || c.away !== undefined)) return 4;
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
      if (c.away !== undefined) return 6;
      empty++;
      continue;
    }
    if (!panes.has(c.pane)) return 6;
    shown.set(c.pane, [...(shown.get(c.pane) ?? []), c]);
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
  const shown = new Map<string, WorkspaceCellDoc[]>();
  for (const [w, s] of starts.entries()) {
    const r = treeRule(st.cells.slice(s, starts[w + 1] ?? st.cells.length), panes, shown);
    if (r !== 0) return r;
  }
  for (const p of st.panes) if (!placesHold(shown.get(p.id) ?? [])) return 6;
  if ([...shown.values()].flat().length > MAX_PANES) return 6;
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
