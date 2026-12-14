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

// The largest version-2 document, built: 70 leaves as chains of L - 1 splits (120 cells, the
// most the format allows), every ID at its longest, names of the character JSON escapes most.
// Go's encoder, writing it back, also escapes <, > and & as 6 bytes each.

import { test } from '@playwright/test';
import { record } from './lib.ts';

const CROCK = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ulidish = (n: number) => '7' + Array.from({ length: 25 }, (_, i) => CROCK[(n * 31 + i * 7) % 32]).join('');
const tabId = (p: string, n: number) => `${p}${String(n).padStart(32 - p.length, '0')}`; // 32 chars, the most

interface Cell {
  workspace: number;
  parent?: number;
  weight: number;
  split?: 'row' | 'column';
  pane?: string;
}

function chain(ws: number, leaves: (string | null)[]): Cell[] {
  const out: Cell[] = [];
  const leaf = (pane: string | null, parent: number | undefined, weight: number): Cell => ({
    workspace: ws,
    ...(parent === undefined ? {} : { parent }),
    weight,
    ...(pane === null ? {} : { pane }),
  });
  if (leaves.length === 1) return [leaf(leaves[0] ?? null, undefined, 10000)];
  let parent: number | undefined;
  let weight = 10000;
  for (let i = 0; i < leaves.length - 1; i++) {
    const at = out.length;
    out.push({ workspace: ws, ...(parent === undefined ? {} : { parent }), weight, split: i % 2 === 0 ? 'column' : 'row' });
    // Four-digit weights for every child.
    out.push(leaf(leaves[i] ?? null, at, 1234));
    parent = at;
    weight = 8766;
    if (i === leaves.length - 2) out.push(leaf(leaves[i + 1] ?? null, at, 8766));
  }
  return out;
}

function maximal(userId: string, nameChar: string): unknown {
  const workspaces = Array.from({ length: 20 }, (_, w) => ({ id: tabId('w', w), name: nameChar.repeat(32 / Buffer.byteLength(nameChar)) }));
  const panes = Array.from({ length: 50 }, (_, i) => ({
    id: tabId('p', i),
    machine_id: `m_${ulidish(i)}`,
    kind: 'terminal',
    ref: `trm_${ulidish(i + 100)}`,
    share_id: `shr_${ulidish(i + 200)}`,
  }));
  // 7 panes and the empty one in each of the first 7 workspaces (49), 1
  // and the empty one in the 8th, the empty one alone in the other 12.
  const cells: Cell[] = [];
  let next = 0;
  for (let w = 0; w < 20; w++) {
    const n = w < 7 ? 7 : w === 7 ? 1 : 0;
    const leaves: (string | null)[] = [];
    for (let i = 0; i < n; i++) leaves.push(panes[next++]?.id ?? null);
    leaves.push(null);
    cells.push(...chain(w, leaves));
  }
  return { user_id: userId, revision: 9007199254740991, state: { v: 2, workspaces, panes, cells } };
}

/** Go's encoding/json length, HTML escaping on. */
const goLen = (s: string) => Buffer.byteLength(s.replace(/[<>&]/g, (c) => `\\u00${c.charCodeAt(0).toString(16)}`));

test('the largest version-2 document', async ({}, info) => {
  test.skip(info.project.name !== 'chromium', 'arithmetic: once');
  const minted = 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U1';
  const rows: Record<string, unknown>[] = [];
  for (const [label, user, ch] of [
    ['minted user ID, names of "', minted, '"'],
    ['minted user ID, names of <', minted, '<'],
    ['255-character user ID of " (str16 allows it), names of "', '"'.repeat(255), '"'],
    ['255-character user ID of <, names of <', '<'.repeat(255), '<'],
    ['minted user ID, names of a 4-byte character (8 each)', minted, '\u{1F600}'],
  ] as const) {
    const doc = maximal(user, ch) as { state: { cells: unknown[]; workspaces: unknown[]; panes: unknown[] } };
    const js = JSON.stringify(doc);
    const part = (x: unknown) => Buffer.byteLength(JSON.stringify(x));
    rows.push({
      case: label,
      cells: doc.state.cells.length,
      dashboardBytes: Buffer.byteLength(js),
      cpWritesBytes: goLen(js),
      workspacesBytes: part(doc.state.workspaces),
      panesBytes: part(doc.state.panes),
      cellsBytes: part(doc.state.cells),
      under32KiB: Buffer.byteLength(js) <= 32768,
    });
  }
  record('largest v2 document', rows);
});
