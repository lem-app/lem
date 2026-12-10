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

// The migration of a version-1 document (ADR-0015 §4.5, WB-09's golden
// cases): deterministic, idempotent, no tab the user had lost but the ones
// that could open nothing or repeat a terminal, and always writable.

import { describe, expect, it } from 'vitest';
import type { WorkspaceStateV1, WorkspaceTabDoc } from '@/api/types';
import { app, machine, terminal } from '@/test-layout';
import { EMPTY_DOC } from '../workspace-doc';
import { V2 } from '../workspace-format';
import { checkRule, derivedId, encode, leaf, leaves, panesOf, split, type Layout } from './model';
import { migrate } from './migrate';
import { normalise } from './normalise';

/** Tab n: 32 characters, the longest ID the wire takes. */
const tid = (n: number) => `tab_${String(n).padStart(28, '0')}`;
const tt = (n: number, m = 1): WorkspaceTabDoc => ({
  id: tid(n),
  machine_id: machine(m),
  kind: 'terminal',
  ref: terminal(n),
});
const ta = (n: number, m = 1): WorkspaceTabDoc => ({
  id: tid(n),
  machine_id: machine(m),
  kind: 'app',
  ref: app(n),
});
const v1 = (tabs: WorkspaceTabDoc[], over: Partial<WorkspaceStateV1> = {}): WorkspaceStateV1 => ({
  ...EMPTY_DOC,
  tabs,
  panes: [tabs[0]?.id ?? '', ''],
  ...over,
});

const shape = (l: Layout) => l.workspaces.map((w) => panesOf(w.root));

function writable(l: Layout): void {
  expect(checkRule(encode(l))).toBe(0);
  expect(V2.writable(l, 'u_1', 1)).toBe(true);
  expect(normalise(l).layout).toBe(l);
}

describe('migrate (§4.5)', () => {
  it('empty: one workspace, w(""), holding the empty pane', () => {
    const m = migrate(EMPTY_DOC);
    expect(m.layout).toEqual({ workspaces: [{ id: derivedId(''), root: leaf(null) }], panes: [] });
    expect(m.dropped).toBe(0);
    expect(m.selected).toBeNull();
    writable(m.layout);
  });

  it('one tab: the first workspace shows it; its ID is w(the tab’s ID)', () => {
    const m = migrate(v1([tt(1)]));
    expect(m.layout.workspaces).toEqual([{ id: derivedId(tid(1)), root: leaf(tid(1)) }]);
    expect(m.layout.panes).toEqual([tt(1)]);
    expect(m.selected).toBe(tid(1));
    writable(m.layout);
  });

  it('single, split, stack; an empty pane is the empty leaf, two are one', () => {
    const tabs = [tt(1), ta(2), tt(3)];
    expect(migrate(v1(tabs, { layout: 'single', panes: [tid(2), ''] })).layout.workspaces[0]?.root).toEqual(
      leaf(tid(2)),
    );
    expect(
      migrate(v1(tabs, { layout: 'split', panes: [tid(1), tid(2)], focus: 1 })).layout.workspaces[0]?.root,
    ).toEqual(split('row', [leaf(tid(1), 5000), leaf(tid(2), 5000)]));
    expect(
      migrate(v1(tabs, { layout: 'stack', panes: [tid(1), tid(2)] })).layout.workspaces[0]?.root,
    ).toEqual(split('column', [leaf(tid(1), 5000), leaf(tid(2), 5000)]));
    expect(migrate(v1(tabs, { layout: 'split', panes: ['', tid(3)] })).layout.workspaces[0]?.root).toEqual(
      split('row', [leaf(null, 5000), leaf(tid(3), 5000)]),
    );
    const none = migrate(v1(tabs, { layout: 'stack', panes: ['', ''] })).layout;
    expect(none.workspaces[0]).toEqual({ id: derivedId(''), root: leaf(null) });
    expect(shape(none)).toEqual([[], [tid(1)], [tid(2)], [tid(3)]]);
    // The focused pane's tab is this device's selected pane.
    expect(migrate(v1(tabs, { layout: 'split', panes: [tid(1), tid(2)], focus: 1 })).selected).toBe(tid(2));
  });

  it('many tabs: every other tab a workspace of its own, in tab order', () => {
    const tabs = Array.from({ length: 6 }, (_, i) => tt(i + 1));
    const m = migrate(v1(tabs, { layout: 'split', panes: [tid(4), tid(2)] }));
    expect(shape(m.layout)).toEqual([[tid(4), tid(2)], [tid(1)], [tid(3)], [tid(5)], [tid(6)]]);
    expect(m.layout.workspaces.map((w) => w.id)).toEqual([4, 1, 3, 5, 6].map((n) => derivedId(tid(n))));
    expect(m.layout.panes.map((p) => p.id)).toEqual(tabs.map((t) => t.id));
    writable(m.layout);
  });

  it('20 tabs: 1 + 19 workspaces; 21: ⌈20/19⌉ = 2 to a workspace, the last holding what is left', () => {
    const twenty = migrate(v1(Array.from({ length: 20 }, (_, i) => tt(i))));
    expect(twenty.layout.workspaces).toHaveLength(20);
    writable(twenty.layout);
    const m = migrate(v1(Array.from({ length: 21 }, (_, i) => tt(i))));
    expect(m.layout.workspaces).toHaveLength(11);
    expect(
      shape(m.layout)
        .slice(1)
        .map((s) => s.length),
    ).toEqual([2, 2, 2, 2, 2, 2, 2, 2, 2, 2]);
    writable(m.layout);
  });

  it('the largest version-1 document: 50 tabs of 32-character IDs, 3 to a workspace, equal weights, the remainder to the last child', () => {
    const tabs = Array.from({ length: 50 }, (_, i) =>
      i % 2 === 0 ? tt(i, 1 + (i % 3)) : ta(i, 1 + (i % 3)),
    );
    const m = migrate(v1(tabs, { layout: 'stack', panes: [tid(10), tid(40)], focus: 1 }));
    expect(m.dropped).toBe(0);
    expect(m.layout.panes).toHaveLength(50);
    // 48 others, ⌈48/19⌉ = 3 to a workspace: 16 of them.
    expect(m.layout.workspaces).toHaveLength(17);
    expect(m.layout.workspaces[1]?.root).toEqual(
      split('row', [leaf(tid(0), 3333), leaf(tid(1), 3333), leaf(tid(2), 3334)]),
    );
    writable(m.layout);
    // Within the 32 KiB body cap, so within the 64 KiB keepalive allowance.
    expect(
      JSON.stringify({ user_id: 'u'.repeat(255), revision: 2 ** 40, state: encode(m.layout) }).length,
    ).toBeLessThan(32 * 1024);
    // Never loses a tab: every one is a pane, in one leaf.
    const shown = m.layout.workspaces.flatMap((w) => panesOf(w.root));
    expect(new Set(shown)).toEqual(new Set(tabs.map((t) => t.id)));
    for (const w of m.layout.workspaces) expect(leaves(w.root).length).toBeLessThanOrEqual(8);
  });

  it('a machine ID not of the minted form, and a terminal twice, are dropped and counted', () => {
    const bad: WorkspaceTabDoc = { id: tid(7), machine_id: 'm_alpha', kind: 'terminal', ref: terminal(7) };
    const twice: WorkspaceTabDoc = { ...tt(1), id: tid(8) };
    const m = migrate(
      v1([tt(1), bad, twice, ta(3), { ...ta(3), id: tid(9) }], { layout: 'split', panes: [tid(8), tid(3)] }),
    );
    expect(m.dropped).toBe(2);
    expect(m.layout.panes.map((p) => p.id)).toEqual([tid(1), tid(3), tid(9)]);
    // The pane that showed the dropped tab is the empty leaf.
    expect(m.layout.workspaces[0]?.root).toEqual(split('row', [leaf(null, 5000), leaf(tid(3), 5000)]));
    writable(m.layout);
  });

  it('a tab whose resource is gone is kept: the inventory closes it later, as for version 1', () => {
    const m = migrate(v1([tt(1), ta(2)]));
    expect(m.layout.panes).toHaveLength(2);
  });

  it('deterministic and idempotent: the same revision migrates to the same document, on any device', () => {
    const doc = v1([tt(1), ta(2), tt(3), ta(4)], { layout: 'split', panes: [tid(3), ''] });
    const a = migrate(doc);
    const b = migrate(structuredClone(doc));
    expect(encode(a.layout)).toEqual(encode(b.layout));
    // normalise changes nothing here.
    expect(normalise(a.layout).layout).toBe(a.layout);
  });
});
