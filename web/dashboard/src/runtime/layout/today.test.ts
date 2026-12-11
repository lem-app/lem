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

// Today's view on the version-2 model (step 2's acceptance bar: no visible
// change): a migrated document shows as the version-1 one did, and a change
// made in the view lands in the model without disturbing other workspaces.

import { describe, expect, it } from 'vitest';
import type { WorkspaceStateV1, WorkspaceTabDoc } from '@/api/types';
import { L, app, col, layoutOf, machine, pid, rng, row, shareId, terminal, tpane, wid } from '@/test-layout';
import { sanitize } from '../workspace-doc';
import { checkRule, encode, leaf, panesOf, split, type Layout, type PaneDoc } from './model';
import { migrate } from './migrate';
import { normalise } from './normalise';
import { fold, project } from './today';

const shape = (l: Layout) => l.workspaces.map((w) => panesOf(w.root));
const normal = (...a: Parameters<typeof layoutOf>): Layout => normalise(layoutOf(...a)).layout;
let n = 0;
const newId = () => wid(500 + n++);

describe('project: a migrated version 1 shows as it did', () => {
  it('for generated version-1 documents (but two empty panes, which are one)', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const r = rng(seed);
      const count = r.int(51);
      const tabs: WorkspaceTabDoc[] = Array.from({ length: count }, (_, i) =>
        r.chance(0.5)
          ? {
              id: `tab_${String(i).padStart(8, '0')}`,
              machine_id: machine(1 + r.int(3)),
              kind: 'terminal',
              ref: terminal(i),
            }
          : {
              id: `tab_${String(i).padStart(8, '0')}`,
              machine_id: machine(1 + r.int(3)),
              kind: 'app',
              ref: app(r.int(5)),
            },
      );
      const slot = () => (count > 0 && r.chance(0.8) ? (r.pick(tabs).id ?? '') : '');
      const v1: WorkspaceStateV1 = sanitize({
        v: 1,
        tabs,
        layout: r.pick(['single', 'split', 'stack'] as const),
        panes: [slot(), slot()],
        focus: r.chance(0.5) ? 0 : 1,
      });
      const m = migrate(v1);
      const focus = v1.focus;
      const p = project(m.layout, '', 0, focus).doc;
      expect(p.tabs, `seed ${seed}`).toEqual(v1.tabs);
      if (v1.panes[0] === '' && v1.panes[1] === '') {
        expect(p.panes, `seed ${seed}`).toEqual(['', '']);
        continue;
      }
      expect(p, `seed ${seed}`).toEqual(v1);
    }
  });

  it('a tree only a later build makes: its first two leaves; a share’s pane is a tab, its share said apart', () => {
    const l = normal(row(L(1), col(L(2), L(3))), L(4));
    l.panes = l.panes.map((p) => (p.id === pid(4) ? { ...p, share_id: shareId(1) } : p));
    const pr = project(l, wid(0), 0, 1);
    expect(pr.doc).toEqual({
      v: 1,
      tabs: [1, 2, 3, 4].map((i) => {
        const t = tpane(i);
        return { id: t.id, machine_id: t.machine_id, kind: t.kind, ref: t.ref };
      }),
      layout: 'split',
      panes: [pid(1), pid(2)],
      focus: 1,
    });
    expect([...pr.shares]).toEqual([[pid(4), shareId(1)]]);
    // The current workspace closed elsewhere: the one now at its place.
    expect(project(l, wid(7), 1, 0).current).toBe(wid(1));
  });
});

describe('fold: a change in today’s view, in the model', () => {
  const tabsOf = (l: Layout): PaneDoc[] => l.panes;

  it('nothing changed: the model as it was, a later build’s tree included', () => {
    const l = normal(row(L(1), col(L(2), L(3))), L(4));
    const out = fold(l, wid(0), tabsOf(l), { layout: 'split', slots: [pid(1), pid(2)] }, newId);
    expect(out).toEqual(l);
  });

  it('a tab from another workspace shown here swaps places with the one it replaced', () => {
    const l = normal(row(L(1), L(2)), row(L(3), L(4)));
    const out = fold(l, wid(0), tabsOf(l), { layout: 'split', slots: [pid(1), pid(4)] }, newId);
    expect(shape(out)).toEqual([
      [pid(1), pid(4)],
      [pid(3), pid(2)],
    ]);
    expect(checkRule(encode(out))).toBe(0);
  });

  it('a tab opened and not shown: a workspace of its own after the current one; a tab closed elsewhere: its leaf goes', () => {
    const l = normal(L(1), row(L(2), L(3)));
    const open = fold(
      l,
      wid(0),
      [...tabsOf(l), tpane(9)],
      { layout: 'single', slots: [pid(1), null] },
      newId,
    );
    expect(shape(open)).toEqual([[pid(1)], [pid(9)], [pid(2), pid(3)]]);
    const closed = fold(
      open,
      wid(0),
      tabsOf(open).filter((p) => p.id !== pid(3)),
      { layout: 'single', slots: [pid(1), null] },
      newId,
    );
    expect(shape(closed)).toEqual([[pid(1)], [pid(9)], [pid(2)]]);
    expect(closed.workspaces[2]?.root).toEqual(leaf(pid(2)));
  });

  it('the tab shown here closed: its pane is the empty one, as the view shows it', () => {
    const l = normal(row(L(1), L(2)));
    const out = fold(l, wid(0), [tpane(1)], { layout: 'split', slots: [pid(1), null] }, newId);
    expect(out.workspaces[0]?.root).toEqual(split('row', [leaf(pid(1), 5000), leaf(null, 5000)]));
  });

  it('a share’s pane is a pane like any other: kept in its place, with its share; closed in the view, gone', () => {
    const l = normal(L(2), L(1));
    l.panes = l.panes.map((p) => (p.id === pid(2) ? { ...p, share_id: shareId(1) } : p));
    const out = fold(l, wid(0), tabsOf(l), { layout: 'stack', slots: [pid(2), null] }, newId);
    // Not moved to the end (review of #298, S3-2): written back as it was read.
    expect(out.panes).toEqual(l.panes);
    expect(shape(out)).toEqual([[pid(2)], [pid(1)]]);
    const closed = fold(
      out,
      wid(0),
      tabsOf(out).filter((p) => p.id !== pid(2)),
      { layout: 'stack', slots: [null, null] },
      newId,
    );
    expect(closed.panes.map((p) => p.id)).toEqual([pid(1)]);
  });
});
