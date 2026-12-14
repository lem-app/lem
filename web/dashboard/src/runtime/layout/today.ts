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

// A tree only a later build makes is shown as its first two leaves and kept as it is until changed
// here.

import type { WorkspaceStateV1 } from '@/api/types';
import {
  leaf,
  leaves,
  panesOf,
  split,
  type Item,
  type Layout,
  type LeafNode,
  type PaneDoc,
  type TreeNode,
} from './model';
import { normalise, pruneLeaves } from './normalise';

export type TodayLayout = WorkspaceStateV1['layout'];

export interface Arrangement {
  layout: TodayLayout;
  slots: readonly [string | null, string | null];
}

export function arrangement(w: Item, shows: (paneId: string) => boolean): Arrangement {
  const pick = (lf: LeafNode | undefined): string | null =>
    lf !== undefined && lf.pane !== null && shows(lf.pane) ? lf.pane : null;
  const r = w.root;
  if (r.kind === 'leaf') return { layout: 'single', slots: [pick(r), null] };
  const ls = leaves(r);
  return { layout: r.dir === 'row' ? 'split' : 'stack', slots: [pick(ls[0]), pick(ls[1])] };
}

const sameArrangement = (a: Arrangement, b: Arrangement): boolean =>
  a.layout === b.layout && a.slots[0] === b.slots[0] && (a.layout === 'single' || a.slots[1] === b.slots[1]);

export function currentOf(l: Layout, current: string, at: number): { item: Item; index: number } {
  let index = l.workspaces.findIndex((w) => w.id === current);
  if (index < 0) index = Math.min(Math.max(0, at), l.workspaces.length - 1);
  const item = l.workspaces[index] ?? l.workspaces[0] ?? { id: '', root: leaf(null) };
  return { item, index: Math.max(0, index) };
}

export function project(
  l: Layout,
  current: string,
  at: number,
  focus: 0 | 1,
): { current: string; index: number; doc: WorkspaceStateV1; shares: ReadonlyMap<string, string> } {
  const { item, index } = currentOf(l, current, at);
  // share_id apart: a version-1 tab has none.
  const tabs = l.panes.map((p) =>
    p.kind === 'app'
      ? { id: p.id, machine_id: p.machine_id, kind: p.kind, ref: p.ref }
      : { id: p.id, machine_id: p.machine_id, kind: p.kind, ref: p.ref },
  );
  const shares = new Map(l.panes.flatMap((p) => (p.share_id === undefined ? [] : [[p.id, p.share_id]])));
  const has = new Set(tabs.map((t) => t.id));
  const a = arrangement(item, (id) => has.has(id));
  return {
    current: item.id,
    index,
    shares,
    doc: {
      v: 1,
      tabs,
      layout: a.layout,
      panes: [a.slots[0] ?? '', a.layout === 'single' ? '' : (a.slots[1] ?? '')],
      focus: a.layout === 'single' ? 0 : focus,
    },
  };
}

const GONE = '\u0000';

function mapLeaves(n: TreeNode, f: (x: LeafNode) => LeafNode): TreeNode {
  return n.kind === 'leaf' ? f(n) : { ...n, children: n.children.map((c) => mapLeaves(c, f)) };
}

export function fold(
  model: Layout,
  current: string,
  panes: readonly PaneDoc[],
  arranged: Arrangement,
  newId: () => string,
): Layout {
  const here = new Set(panes.map((p) => p.id));
  const kept = [...panes];
  const keep = here;
  const ci = Math.max(
    0,
    model.workspaces.findIndex((w) => w.id === current),
  );
  let workspaces: Item[] = model.workspaces.map((w, i) => ({
    ...w,
    root:
      i === ci
        ? mapLeaves(w.root, (x) => (x.pane !== null && !keep.has(x.pane) ? { ...x, pane: null } : x))
        : pruneLeaves(w.root, (x) => x.pane === null || keep.has(x.pane)),
  }));
  const cur = workspaces[ci];
  if (cur === undefined) return normalise({ workspaces, panes: kept }, model).layout;
  const shown = (id: string | null): string | null => (id !== null && here.has(id) ? id : null);
  const want: Arrangement = {
    layout: arranged.layout,
    slots: [shown(arranged.slots[0]), arranged.layout === 'single' ? null : shown(arranged.slots[1])],
  };
  const made: Item[] = [];
  if (
    !sameArrangement(
      arrangement(cur, (id) => here.has(id)),
      want,
    )
  ) {
    const slotIds = want.slots.filter((s): s is string => s !== null);
    const before = panesOf(cur.root);
    const queue = before.filter((id) => !slotIds.includes(id));
    const movedIn = new Set(slotIds.filter((id) => !before.includes(id)));
    workspaces = workspaces.map((w, i) =>
      i === ci
        ? w
        : {
            ...w,
            root: pruneLeaves(
              mapLeaves(w.root, (x) =>
                x.pane !== null && movedIn.has(x.pane) ? { ...x, pane: queue.shift() ?? GONE } : x,
              ),
              (x) => x.pane !== GONE,
            ),
          },
    );
    const old = cur.root;
    const [w0, w1] =
      old.kind === 'split' && old.children.length === 2
        ? [old.children[0]?.weight ?? 5000, old.children[1]?.weight ?? 5000]
        : [5000, 5000];
    const root =
      want.layout === 'single'
        ? leaf(want.slots[0])
        : split(want.layout === 'split' ? 'row' : 'column', [
            leaf(want.slots[0], w0),
            leaf(want.slots[1], w1),
          ]);
    workspaces[ci] = { ...cur, root };
    for (const id of queue) made.push({ id: newId(), root: leaf(id) });
  }
  const placed = new Set([...workspaces, ...made].flatMap((w) => panesOf(w.root)));
  for (const p of panes) if (!placed.has(p.id)) made.push({ id: newId(), root: leaf(p.id) });
  workspaces.splice(ci + 1, 0, ...made);
  return normalise({ workspaces, panes: kept }, model).layout;
}
