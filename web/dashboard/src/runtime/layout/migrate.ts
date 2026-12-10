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
 * Migration of a version-1 document to version 2 (ADR-0015 §4.5): a pure
 * function of the document, so two devices that migrate one revision write
 * the same version 2, and a device that migrates it again gets it again.
 *
 *   - Each tab, in order, becomes a pane with the same ID, machine, kind and
 *     ref; one whose machine ID is not of the minted form, or that repeats a
 *     terminal, is dropped and counted.
 *   - Today's Workspace is the first workspace, holding the tabs the two
 *     panes show: single a leaf, split a row, stack a column, 5000 each; an
 *     empty pane is the empty leaf, and two empty panes one empty leaf.
 *   - Every other tab, in tab order: a workspace each while there are at most
 *     19 of them, else ⌈n/19⌉ to a workspace (the last holding what is left),
 *     each a row of equal weights, the weight's remainder to the last child.
 *   - A workspace's ID is w(x), x its first tab's ID ("" for none).
 *   - The tab in the focused pane is this device's selected pane.
 */

import type { WorkspaceStateV1 } from '@/api/types';
import { sanitize } from '../workspace-doc';
import {
  MAX_WORKSPACES,
  MINTED_MACHINE,
  TOTAL_WEIGHT,
  derivedId,
  leaf,
  panesOf,
  split,
  type Item,
  type Layout,
  type PaneDoc,
  type TreeNode,
} from './model';
import { normalise } from './normalise';

export interface Migrated {
  layout: Layout;
  /** Tabs dropped: a machine ID not minted, or a terminal twice. */
  dropped: number;
  /** The pane the first workspace's focused slot shows, if any. */
  selected: string | null;
}

/** A row of `ids` with equal weights, the remainder to the last child. */
function row(ids: string[]): TreeNode {
  if (ids.length === 1) return leaf(ids[0] ?? null);
  const each = Math.floor(TOTAL_WEIGHT / ids.length);
  return split(
    'row',
    ids.map((id, i) => leaf(id, i === ids.length - 1 ? TOTAL_WEIGHT - each * (ids.length - 1) : each)),
  );
}

const item = (root: TreeNode): Item => ({ id: derivedId(panesOf(root)[0] ?? ''), root });

export function migrate(v1: WorkspaceStateV1): Migrated {
  const d = sanitize(v1);
  const panes: PaneDoc[] = [];
  const terminals = new Set<string>();
  let dropped = 0;
  for (const t of d.tabs) {
    const key = `${t.machine_id}\n${t.ref}`;
    if (!MINTED_MACHINE.test(t.machine_id) || (t.kind === 'terminal' && terminals.has(key))) {
      dropped++;
      continue;
    }
    if (t.kind === 'terminal') terminals.add(key);
    panes.push({ ...t });
  }
  const has = new Set(panes.map((p) => p.id));
  const slot = (id: string): string | null => (id !== '' && has.has(id) ? id : null);
  const [a, b] = [slot(d.panes[0]), slot(d.panes[1])];
  let first: TreeNode;
  if (d.layout === 'single' || (a === null && b === null)) first = leaf(a);
  else first = split(d.layout === 'split' ? 'row' : 'column', [leaf(a, 5000), leaf(b, 5000)]);
  const shown = new Set(panesOf(first));
  const others = panes.filter((p) => !shown.has(p.id)).map((p) => p.id);
  const per = others.length <= MAX_WORKSPACES - 1 ? 1 : Math.ceil(others.length / (MAX_WORKSPACES - 1));
  const workspaces: Item[] = [item(first)];
  for (let i = 0; i < others.length; i += per) workspaces.push(item(row(others.slice(i, i + per))));
  const focused = d.layout === 'single' ? a : d.focus === 0 ? a : b;
  // normalise changes nothing here (asserted in the tests); it runs, as
  // after every migration, so what is shown and written always passes.
  return { layout: normalise({ workspaces, panes }).layout, dropped, selected: focused };
}
