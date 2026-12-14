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

// A pure function of the document: two devices that migrate one revision write the same version 2.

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
  dropped: number;
  selected: string | null;
}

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
  // normalise changes nothing here; it runs so what is shown and written always passes.
  return { layout: normalise({ workspaces, panes }).layout, dropped, selected: focused };
}
