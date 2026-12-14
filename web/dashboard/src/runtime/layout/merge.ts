// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { MAX_PANES, sameItem, type Item, type Layout, type PaneDoc, type TreeNode } from './model';
import { normalise, type Normalised } from './normalise';

function placeAfter<T extends { id: string }>(into: T[], x: T, order: readonly T[]): void {
  const i = order.findIndex((o) => o.id === x.id);
  for (let j = i - 1; j >= 0; j--) {
    const before = order[j];
    const k = before === undefined ? -1 : into.findIndex((o) => o.id === before.id);
    if (k >= 0) {
      into.splice(k + 1, 0, x);
      return;
    }
  }
  into.unshift(x);
}

function emptied(n: TreeNode, gone: (id: string) => boolean): TreeNode {
  if (n.kind === 'leaf') return n.pane !== null && gone(n.pane) ? { ...n, pane: null } : n;
  return { ...n, children: n.children.map((c) => emptied(c, gone)) };
}

export function mergeLayouts(base: Layout, local: Layout, remote: Layout): Normalised {
  let closed = 0;
  const inBase = new Set(base.panes.map((p) => p.id));
  const inLocal = new Set(local.panes.map((p) => p.id));
  const closedHere = (id: string) => inBase.has(id) && !inLocal.has(id);
  const panes: PaneDoc[] = remote.panes.filter((p) => !closedHere(p.id));
  for (const p of local.panes) {
    if (inBase.has(p.id) || panes.some((x) => x.id === p.id)) continue;
    if (panes.length >= MAX_PANES) {
      closed++;
      continue;
    }
    placeAfter(panes, p, local.panes);
  }

  const b = new Map(base.workspaces.map((w) => [w.id, w]));
  const l = new Map(local.workspaces.map((w) => [w.id, w]));
  const mine = (id: string): Item | undefined => {
    const here = l.get(id);
    const was = b.get(id);
    return here !== undefined && (was === undefined || !sameItem(here, was)) ? here : undefined;
  };
  const out: Item[] = [];
  for (const r of remote.workspaces) {
    const here = mine(r.id);
    const was = b.get(r.id);
    if (here !== undefined) out.push(here);
    else if (was !== undefined && !l.has(r.id)) {
      // Kept because the stored side changed it; the panes closed with it here stay closed as its
      // empty pane.
      if (!sameItem(r, was)) out.push({ ...r, root: emptied(r.root, (id) => closedHere(id)) });
    } else out.push(r);
  }
  for (const w of local.workspaces) {
    if (out.some((o) => o.id === w.id) || mine(w.id) === undefined) continue;
    placeAfter(out, w, local.workspaces);
  }

  const n = normalise({ workspaces: out, panes }, remote);
  return { layout: n.layout, closed: closed + n.closed };
}
