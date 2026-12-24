// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Total and deterministic: runs after every edit, migration and merge, before anything is shown or
// written. Its output passes checkRule for any decodable layout; a passing layout comes back
// unchanged.
// The step order makes a second pass change nothing: checked at every call (NotSettled).

import {
  MAX_CHILDREN,
  MAX_LEAVES,
  MAX_PANES,
  MAX_WORKSPACES,
  MIN_WEIGHT,
  TOTAL_WEIGHT,
  freshId,
  holds,
  leaf,
  leaves,
  paneKeys,
  panesOf,
  sameLayout,
  split,
  withHomes,
  workspaceOf,
  type Item,
  type Layout,
  type LeafNode,
  type PaneDoc,
  type TreeNode,
} from './model';

export interface Normalised {
  layout: Layout;
  closed: number;
}

const STRICT = import.meta.env.DEV;

export class NotSettled extends Error {
  constructor() {
    super('normalise: a second pass changed the layout');
    this.name = 'NotSettled';
  }
}

const MAX_PASSES = 4;

// In a release, a pass that still changes is returned as it is: the check before any write keeps it
// from the control plane.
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
      // One line, the same in every console: the runtime harness fails a spec on it.
      console.error(`${e.name}: ${e.message}`);
    }
    l = r.layout;
  }
  return { layout: l, closed };
}

export function pass(input: Layout, stored: Layout | null): Normalised {
  let closed = 0;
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

  const byId = new Map(panes.map((p) => [p.id, p]));
  workspaces = workspaces.map((w) => ({ ...w, root: prune(w.root, (id) => byId.has(id)) }));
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
  const storedWs = new Map<string, string>();
  for (const p of stored?.panes ?? []) {
    const w = stored?.workspaces[workspaceOf(stored, p.id)];
    if (w !== undefined) storedWs.set(p.id, w.id);
  }
  const leavesIn = new Map<string, Map<string, LeafNode>>();
  for (const w of workspaces) {
    for (const lf of leaves(w.root)) {
      if (lf.pane === null || !kept.has(lf.pane)) continue;
      const at = leavesIn.get(lf.pane) ?? new Map<string, LeafNode>();
      leavesIn.set(lf.pane, at);
      if (!at.has(w.id)) at.set(w.id, lf);
    }
  }
  const fifty = new Set(storedFirst(order().filter((id) => kept.has(id))).slice(0, MAX_PANES));
  for (const id of kept) {
    if (fifty.has(id)) continue;
    kept.delete(id);
    closed++;
  }
  let room = MAX_PANES - kept.size;
  const homes = new Map<string, string[]>();
  for (const id of storedFirst([...kept])) {
    const at = leavesIn.get(id) ?? new Map<string, LeafNode>();
    const named = [...new Set(byId.get(id)?.homes ?? [])].filter((ws) => at.has(ws));
    const home = storedWs.get(id);
    const [live, ...rest] =
      named.length > 0 ? named : home !== undefined && at.has(home) ? [home] : [...at.keys()].slice(0, 1);
    if (live === undefined) continue;
    const fit = rest.slice(0, room);
    room -= fit.length;
    homes.set(id, [live, ...fit]);
  }
  workspaces = workspaces.map((w) => ({
    ...w,
    root: pruneLeaves(
      w.root,
      (lf) =>
        lf.pane === null ||
        (homes.get(lf.pane)?.includes(w.id) === true && leavesIn.get(lf.pane)?.get(w.id) === lf),
    ),
  }));
  const outPanes = panes.filter((p) => kept.has(p.id));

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
  const cut = workspaces.map((w) => leaves(w.root).slice(MAX_LEAVES));
  workspaces = workspaces.map((w, i) => ({
    ...w,
    root: pruneLeaves(w.root, (lf) => cut[i]?.includes(lf) !== true),
  }));
  const seated = new Set(workspaces.flatMap((w) => panesOf(w.root)));
  const after = cut.map((ls) =>
    ls.flatMap((lf) => {
      if (lf.pane === null || seated.has(lf.pane)) return [];
      seated.add(lf.pane);
      return [lf.pane];
    }),
  );
  const out: Item[] = [];
  const spill: string[] = [];
  let consumed = 0;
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
  workspaces = workspaces.filter((w) => leaves(w.root).length > 0);
  const finalPanes = outPanes
    .filter((p) => kept.has(p.id))
    .map((p) => {
      const had = homes.get(p.id) ?? [];
      return withHomes(
        p,
        had.filter((ws) => workspaces.some((w) => w.id === ws && holds(w, p.id))),
      );
    });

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

// Every leaf its own object: step 1 tells leaves apart by identity.
function clone(n: TreeNode): TreeNode {
  return n.kind === 'leaf' ? { ...n } : { ...n, children: n.children.map(clone) };
}

function prune(n: TreeNode, keep: (paneId: string) => boolean): TreeNode {
  return pruneLeaves(n, (lf) => lf.pane === null || keep(lf.pane));
}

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

function addChild(root: TreeNode, paneId: string): TreeNode {
  if (root.kind === 'leaf') return split('row', [{ ...root, weight: 1 }, leaf(paneId, 1)], root.weight);
  const mean = root.children.reduce((s, c) => s + c.weight, 0) / Math.max(1, root.children.length);
  return { ...root, children: [...root.children, leaf(paneId, mean > 0 ? mean : 1)] };
}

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

function weightsPass(ws: number[]): boolean {
  return (
    ws.every((w) => Number.isInteger(w) && w >= MIN_WEIGHT) && ws.reduce((s, w) => s + w, 0) === TOTAL_WEIGHT
  );
}

function weigh(n: TreeNode): TreeNode {
  if (n.kind === 'leaf') return n;
  const ws = n.children.map((c) => c.weight);
  const next = weightsPass(ws) ? ws : share(ws);
  return { ...n, children: n.children.map((c, i) => weigh({ ...c, weight: next[i] ?? MIN_WEIGHT })) };
}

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
