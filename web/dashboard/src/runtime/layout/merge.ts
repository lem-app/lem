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
 * The merge of ADR-0015 §4.6: this device's change since `base` made again on
 * what another device stored (`remote`), then normalise(merged, remote).
 *
 *   1. Panes: what is stored, less the panes this device closed since the
 *      base, plus those it opened (after the pane they follow here) while
 *      there are fewer than 50; the rest are closed and counted.
 *   2. Workspaces, by ID: one this device made or changed since the base
 *      (tree, weights, name) is this device's; one it closed is gone, unless
 *      the stored side changed it since the base, when the stored one is kept
 *      (the panes this device closed with it stay closed: their leaves are
 *      the empty pane, so it is still there to see); every other is the
 *      stored one. In the stored order; one this device made (or changed and
 *      the stored side closed) after the one it follows here.
 *   3. normalise settles what the two sides did to one pane (moved here,
 *      its workspace resized there: it ends in one workspace).
 */

import { MAX_PANES, sameItem, type Item, type Layout, type PaneDoc, type TreeNode } from './model';
import { normalise, type Normalised } from './normalise';

/** `x` placed after the nearest of `order`'s earlier entries that `into`
 * holds (first if none): how both panes and workspaces keep their place. */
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

/** The tree with the leaves of the panes `gone` says replaced by the empty pane. */
function emptied(n: TreeNode, gone: (id: string) => boolean): TreeNode {
  if (n.kind === 'leaf') return n.pane !== null && gone(n.pane) ? { ...n, pane: null } : n;
  return { ...n, children: n.children.map((c) => emptied(c, gone)) };
}

export function mergeLayouts(base: Layout, local: Layout, remote: Layout): Normalised {
  let closed = 0;
  // 1. Panes.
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

  // 2. Workspaces.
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
      // Closed here: gone, unless the stored side changed it since. Kept,
      // the panes closed with it here stay closed: their leaves are its
      // empty pane, so it is still there (normalise keeps one).
      if (!sameItem(r, was)) out.push({ ...r, root: emptied(r.root, (id) => closedHere(id)) });
    } else out.push(r);
  }
  for (const w of local.workspaces) {
    if (out.some((o) => o.id === w.id) || mine(w.id) === undefined) continue;
    placeAfter(out, w, local.workspaces);
  }

  // 3. normalise, over the stored side.
  const n = normalise({ workspaces: out, panes }, remote);
  return { layout: n.layout, closed: closed + n.closed };
}
