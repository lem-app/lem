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

// Workspaces (ADR-0015 step 2b): a share's pane kept in
// the document and connected only through Shared with me (§8), the current
// workspace switched by the user and kept against another device's document
// (§3.5, §6.3 rule 4), the hold (§4.6), the tree drawn (§5.1) and the
// changes of no act of the user's (§6.3 rule 3).

import { describe, expect, it, vi } from 'vitest';
import type { ShareItem } from '@/api/types';
import type { Loaded } from '@/app-context';
import type { DashboardConfig } from '@/lib/config';
import { L, apane, app, layoutOf, machine, pid, row, shareId, tpane, wid } from '@/test-layout';
import { leaf, panesOf, split, type Layout } from './layout/model';
import { writeElsewhere } from './persist';
import { Workspaces } from './workspace';

vi.mock('./connection', () => ({
  ResourceConnection: class {
    close = vi.fn();
    snapshot = { status: 'connecting' };
    subscribe = () => () => {};
  },
}));
vi.mock('@lem/runtime/lem-label.js', () => ({
  resourceOrigin: async () => 'https://rexample.u.lem.test',
  originCore: async () => 'example',
}));

const CFG = { cpOrigin: 'https://app.lem.test', originSuffix: 'u.lem.test', originPort: '', build: 'b' };

/** Version 2, not shown: nothing connects (wake). */
const workspaces = () =>
  new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', null, { panes: true });

/** The app app(2) on machine(1), shared with this user as shareId(1). */
const share = (over: Partial<ShareItem> = {}): ShareItem => ({
  id: shareId(1),
  machine_id: machine(1),
  machine_alias: 'nas',
  resource: app(2),
  resource_label: 'grafana',
  upstream: { port: 3000, family: 'v4' },
  role: 'app.user',
  state: 'active',
  lifetime: 3600,
  created_at: 0,
  invite_expires_at: 0,
  owner_id: 'u_2',
  owner_name: 'Owner',
  owner_provider: 'github',
  ...over,
});
const listed = (...s: ShareItem[]): Loaded<ShareItem[]> => ({ state: 'ok', value: s });

/** A terminal of this user's beside an app shared with them, as another device stored it. */
const withShare = (sid = shareId(1)): Layout => ({
  workspaces: [{ id: wid(0), root: row(L(1), L(2)) }],
  panes: [tpane(1), apane(2, 2, 1, { share_id: sid })],
});

const tabOf = (ws: Workspaces, id: string) => ws.snapshot.tabs.find((t) => t.id === id);

describe('a share’s pane in the document (§8)', () => {
  it('[secure] adopted from another device it waits, unconnected, for Shared with me; then connects only through an active share of that very resource', () => {
    const ws = workspaces();
    ws.adoptLayout(withShare());
    const t = tabOf(ws, pid(2));
    expect(t?.guest?.shareId).toBe(shareId(1));
    expect(t?.idle, 'connectable before the list was read').toBe('unchecked');
    // The list says the share is for another resource: a forged or stale
    // share_id opens nothing.
    ws.reconcileShares(listed(share({ resource: app(3) })));
    expect(tabOf(ws, pid(2))?.idle, '[secure] a share of another app opened this one').toBe('ended');
    ws.reconcileShares(listed(share({ machine_id: machine(2) })));
    expect(tabOf(ws, pid(2))?.idle, '[secure] a share on another machine opened this one').toBe('ended');
    ws.reconcileShares(
      listed(share({ resource: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW', role: 'terminal.viewer' })),
    );
    expect(tabOf(ws, pid(2))?.idle, '[secure] a terminal share opened an app').toBe('ended');
    ws.reconcileShares(listed());
    expect(tabOf(ws, pid(2))?.idle, '[secure] a share not listed opened it').toBe('ended');
    // The very share, active: ready, named by it.
    ws.reconcileShares(listed(share()));
    const ok = tabOf(ws, pid(2));
    expect(ok).toMatchObject({ idle: 'ready', label: 'grafana', machineAlias: "Owner's nas" });
    expect(ok?.guest).toMatchObject({
      shareId: shareId(1),
      role: 'app.user',
      ownerName: 'Owner',
      ownerId: 'u_2',
    });
    // Its share over: the pane stays, ended, until the user closes it (§8.2).
    ws.reconcileShares(listed(share({ state: 'revoked' })));
    expect(tabOf(ws, pid(2))?.idle).toBe('ended');
    expect(ws.snapshot.tabs.map((x) => x.id)).toEqual([pid(1), pid(2)]);
  });

  it('a list not read yet, or that failed, changes nothing', () => {
    const ws = workspaces();
    ws.adoptLayout(withShare());
    ws.reconcileShares({ state: 'loading' });
    ws.reconcileShares({ state: 'error', message: 'x' });
    expect(tabOf(ws, pid(2))?.idle).toBe('unchecked');
  });

  it('a pane adopted after the list was read is checked against it at once', () => {
    const ws = workspaces();
    ws.reconcileShares(listed(share()));
    ws.adoptLayout(withShare());
    expect(tabOf(ws, pid(2))?.idle).toBe('ready');
  });

  it('is kept in the document with its share through this device’s own changes', () => {
    const ws = workspaces();
    ws.adoptLayout(withShare());
    ws.setLayout('stack');
    ws.show(pid(2));
    const p = ws.toLayout().panes.find((x) => x.id === pid(2));
    expect(p?.share_id).toBe(shareId(1));
    ws.close(pid(2));
    expect(ws.toLayout().panes.map((x) => x.id)).toEqual([pid(1)]);
  });

  it('[secure] another device’s document naming another share for the pane: a new pane, checked again, never the old connection', () => {
    const ws = workspaces();
    ws.adoptLayout(withShare());
    ws.reconcileShares(listed(share()));
    const before = tabOf(ws, pid(2));
    ws.adoptLayout(withShare(shareId(7)));
    const after = tabOf(ws, pid(2));
    expect(after).not.toBe(before);
    expect(after?.guest?.shareId).toBe(shareId(7));
    expect(after?.idle, '[secure] the pane kept the other share’s access').toBe('ended');
  });
});

describe('a share listed but not active yet (review of #302, S3-4)', () => {
  it('is pending, not ended, and connects once the share is active', () => {
    const ws = workspaces();
    ws.adoptLayout(withShare());
    ws.reconcileShares(listed(share({ state: 'accepted' })));
    expect(tabOf(ws, pid(2))?.idle).toBe('pending');
    ws.reconcileShares(listed(share()));
    expect(tabOf(ws, pid(2))?.idle).toBe('ready');
  });
});

describe('a share’s pane put in its own tab, then Use here (review of #302, S3-5)', () => {
  it('is checked against Shared with me at once, by the user’s act (no hush)', () => {
    localStorage.clear();
    writeElsewhere(localStorage, 'u_1', pid(2), true);
    const ws = new Workspaces(
      CFG as unknown as DashboardConfig,
      {} as never,
      {} as never,
      'u_1',
      localStorage,
      {
        panes: true,
      },
    );
    ws.reconcileShares(listed(share()));
    ws.adoptLayout(withShare());
    expect(tabOf(ws, pid(2))).toMatchObject({ elsewhere: true, idle: 'unchecked' });
    const mark = ws.autoMark;
    ws.useHere(pid(2));
    expect(tabOf(ws, pid(2))?.idle, 'it waited for a change of the list').toBe('ready');
    expect(ws.autoMark, 'the user’s Use here counted as no act of theirs').toBe(mark);
    localStorage.clear();
  });
});

describe('openShared: one pane per shared resource (review of #302, S2-1, S2-2)', () => {
  const T = 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9T5';
  const termShare = (n: number, over: Partial<ShareItem> = {}): ShareItem =>
    share({
      id: shareId(n),
      resource: T,
      resource_label: 'build',
      role: n === 1 ? 'terminal.viewer' : 'terminal.typist',
      upstream: undefined,
      ...over,
    });
  const names = { label: 'build', machine: "Owner's nas", owner: 'Owner' };
  const appNames = { label: 'grafana', machine: "Owner's nas", owner: 'Owner' };
  /** The connection's state, as a revoke sets it. */
  const revoke = (ws: Workspaces, id: string) => {
    const c = tabOf(ws, id)?.conn as unknown as { snapshot: Record<string, unknown> };
    c.snapshot = { ...c.snapshot, revoked: true };
  };

  it('[secure] a second share of one terminal that lets the user do no more shows the pane there is: never a second pane the document drops and the next document closes', async () => {
    const ws = workspaces();
    const one = await ws.openShared(termShare(2), names);
    const two = await ws.openShared(termShare(1), names);
    expect(two, '[secure] a second pane of one terminal').toBe(one);
    expect(ws.snapshot.tabs.filter((t) => t.ref.id === T)).toHaveLength(1);
    expect(ws.toLayout().panes.map((p) => p.id)).toEqual([one]);
    // Another device's document as this one stands: the pane stays, connected.
    const conn = tabOf(ws, one)?.conn;
    ws.adoptLayout(ws.toLayout());
    expect(tabOf(ws, one)?.conn).toBe(conn);
  });

  it('Open on Can type, the pane through View only shown: it moves to the share opened, in its place (review of #302, V-S3-1)', async () => {
    const ws = workspaces();
    const view = await ws.openShared(termShare(1), names);
    const conn = tabOf(ws, view)?.conn;
    const typed = await ws.openShared(termShare(2), names);
    expect(typed, 'Open on Can type gave the View only pane').not.toBe(view);
    expect(tabOf(ws, view)).toBeUndefined();
    expect(conn?.close).toHaveBeenCalled();
    expect(tabOf(ws, typed)?.guest).toMatchObject({ shareId: shareId(2), role: 'terminal.typist' });
    expect(ws.snapshot.tabs.filter((t) => t.ref.id === T)).toHaveLength(1);
    expect(ws.toLayout().panes.map((p) => [p.id, p.share_id])).toEqual([[typed, shareId(2)]]);
    expect(ws.toLayout().workspaces.map((w) => w.root)).toEqual([leaf(typed)]);
  });

  it('a pane through another share that is not connected (not ended) gives way at the first Open', async () => {
    const ws = workspaces();
    ws.adoptLayout(withShare());
    expect(tabOf(ws, pid(2))?.idle).toBe('unchecked');
    const fresh = await ws.openShared(share({ id: shareId(2) }), appNames);
    expect(fresh, 'a second Open was needed').not.toBe(pid(2));
    expect(tabOf(ws, pid(2))).toBeUndefined();
    expect(panesOf(ws.toLayout().workspaces[0]?.root ?? leaf(null))).toContain(fresh);
  });

  it('a give waiting for a pane closed goes with it (review of #302, V-S3-3)', async () => {
    const ws = workspaces();
    const one = await ws.openShared(termShare(1), names);
    ws.show(one);
    expect(ws.wantsKeys()).toBe(one);
    ws.close(one);
    expect(ws.wantsKeys()).toBeNull();
  });

  it('[secure] an app’s pane whose access ended is not the answer: the new share’s pane takes its place', async () => {
    const ws = workspaces();
    const old = await ws.openShared(share(), appNames);
    revoke(ws, old);
    const fresh = await ws.openShared(share({ id: shareId(2) }), appNames);
    expect(fresh, '[secure] Open on the new share brought back the ended pane').not.toBe(old);
    expect(tabOf(ws, old)).toBeUndefined();
    expect(tabOf(ws, fresh)?.guest?.shareId).toBe(shareId(2));
    expect(ws.snapshot.panes).toContain(fresh);
    expect(ws.toLayout().panes.map((p) => [p.id, p.share_id])).toEqual([[fresh, shareId(2)]]);
  });

  it('[secure] the same for a pane ended before it connected (another device’s, its share over)', async () => {
    const ws = workspaces();
    ws.adoptLayout(withShare());
    ws.reconcileShares(listed(share({ state: 'revoked' }), share({ id: shareId(2) })));
    expect(tabOf(ws, pid(2))?.idle).toBe('ended');
    const fresh = await ws.openShared(share({ id: shareId(2) }), appNames);
    expect(fresh).not.toBe(pid(2));
    expect(tabOf(ws, pid(2))).toBeUndefined();
    expect(tabOf(ws, fresh)?.guest?.shareId).toBe(shareId(2));
  });

  it('an app’s pane still open through another share is shown', async () => {
    const ws = workspaces();
    const one = await ws.openShared(share(), appNames);
    expect(await ws.openShared(share({ id: shareId(2) }), appNames)).toBe(one);
  });

  it('Version 1: Shared with me never changes a guest tab (as main: review of #302, V-S3-2)', async () => {
    const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', null, {
      panes: false,
    });
    const a = await ws.openShared(share(), appNames);
    const t = tabOf(ws, a);
    ws.reconcileShares(listed(share({ state: 'revoked' })));
    ws.reconcileShares(listed());
    expect(tabOf(ws, a)).toBe(t);
  });

  it('Version 1: as before, by the share only (a second share, a new tab; its ended tab, shown)', async () => {
    const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', null, {
      panes: false,
    });
    const a = await ws.openShared(share(), appNames);
    const b = await ws.openShared(share({ id: shareId(2) }), appNames);
    expect(b).not.toBe(a);
    const t1 = await ws.openShared(termShare(1), names);
    const t2 = await ws.openShared(termShare(2), names);
    expect(t2).not.toBe(t1);
    revoke(ws, a);
    expect(await ws.openShared(share(), appNames)).toBe(a);
  });
});

describe('the current workspace (§3.5, §6.3 rule 4)', () => {
  it('switched by the user: its panes shown, every tab kept as it was (no frame moves), the document unchanged', () => {
    const ws = workspaces();
    const l = layoutOf(L(1), L(2));
    ws.adoptLayout(l);
    expect(ws.workspaceIds).toEqual([wid(0), wid(1)]);
    expect(ws.currentWorkspace).toBe(wid(0));
    expect(ws.snapshot.panes).toEqual([pid(1), null]);
    const tabs = ws.snapshot.tabs;
    expect(ws.switchTo(wid(1))).toBe(true);
    expect(ws.currentWorkspace).toBe(wid(1));
    expect(ws.snapshot.panes).toEqual([pid(2), null]);
    ws.snapshot.tabs.forEach((t, i) => expect(t).toBe(tabs[i]));
    expect(ws.toLayout()).toBe(l);
    expect(ws.switchTo('work_none')).toBe(false);
    expect(ws.currentWorkspace).toBe(wid(1));
  });

  it('another device’s document never switches it: the current one kept by ID wherever it moved', () => {
    const ws = workspaces();
    ws.adoptLayout(layoutOf(L(1), L(2)));
    ws.switchTo(wid(1));
    const l = layoutOf(L(1), L(2));
    ws.adoptLayout({ ...l, workspaces: [...l.workspaces].reverse() });
    expect(ws.currentWorkspace).toBe(wid(1));
    expect(ws.snapshot.panes).toEqual([pid(2), null]);
  });

  it('version 1 has none to switch', () => {
    const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', null, {
      panes: false,
    });
    expect(ws.switchTo(wid(0))).toBe(false);
    expect(ws.workspaceIds).toEqual([]);
  });
});

describe('the hold (§4.6)', () => {
  it('held while any holder holds: a drag’s end does not end a press still down', () => {
    const ws = workspaces();
    const seen: boolean[] = [];
    ws.setHold((on) => seen.push(on));
    ws.hold(true, 'press');
    ws.hold(true, 'drag');
    ws.hold(false, 'drag');
    expect(seen).toEqual([true]);
    ws.hold(false, 'press');
    expect(seen).toEqual([true, false]);
  });

  it('a sync wired while held is told at once', () => {
    const ws = workspaces();
    ws.hold(true);
    const seen: boolean[] = [];
    ws.setHold((on) => seen.push(on));
    expect(seen).toEqual([true]);
  });
});

describe('the panes shown (§4.7, §5.3)', () => {
  const two = (): Layout => ({
    workspaces: [
      { id: wid(0), root: split('row', [L(1, 3000), L(2, 7000)]) },
      { id: wid(1), root: L(3) },
    ],
    panes: [tpane(1), tpane(2), tpane(3)],
  });

  it('every pane of the current workspace; the zoomed one; the selected one on a narrow screen or under the fit rule', () => {
    const ws = workspaces();
    ws.adoptLayout(two());
    expect(ws.shownPanes()).toEqual([pid(1), pid(2)]);
    ws.zoom(pid(2));
    expect(ws.shownPanes()).toEqual([pid(2)]);
    expect(ws.snapshot.tiles?.zoom).toBe(pid(2));
    ws.zoom(null);
    ws.select(pid(2));
    ws.setNarrow(true);
    expect(ws.shownPanes()).toEqual([pid(2)]);
    ws.setNarrow(false);
    ws.setCramped(true);
    expect(ws.shownPanes()).toEqual([pid(2)]);
    ws.setCramped(false);
    ws.switchTo(wid(1));
    expect(ws.shownPanes()).toEqual([pid(3)]);
  });

  it('[secure] no edit re-creates a tab: split, move, swap, edge, resize and switch keep every tab object (WB-07)', () => {
    const ws = workspaces();
    ws.adoptLayout(two());
    const tabs = new Map(ws.snapshot.tabs.map((t) => [t.id, t]));
    const same = () => ws.snapshot.tabs.forEach((t) => expect(t).toBe(tabs.get(t.id)));
    expect(ws.splitPane(pid(1), 'bottom')).toBeNull();
    same();
    expect(ws.movePane(pid(3), { beside: '', side: 'right' })).toBeNull();
    same();
    expect(ws.movePane(pid(2), { swap: pid(1) })).toBeNull();
    same();
    expect(ws.movePane(pid(1), { edge: 'top' })).toBeNull();
    same();
    expect(ws.movePane(pid(3), { newWorkspace: true })).toBeNull();
    same();
    ws.switchTo(ws.workspaceIds[0] ?? '');
    expect(ws.evenSizes(pid(2))).toBeNull();
    same();
    expect(
      ws
        .toLayout()
        .panes.map((p) => p.id)
        .sort(),
    ).toEqual([pid(1), pid(2), pid(3)]);
  });

  it('an edit the model refuses is said and changes nothing', () => {
    const ws = workspaces();
    ws.adoptLayout(two());
    const before = ws.toLayout();
    expect(ws.splitPane(pid(1), 'right')).toBeNull();
    expect(ws.splitPane(pid(2), 'right')).toBe('empty');
    expect(ws.snapshot.notice).toBe('This workspace already has an empty pane.');
    expect(ws.toLayout()).not.toBe(before);
    expect(ws.closeLeaf('')).toBeNull();
    expect(panesOf(ws.toLayout().workspaces[0]?.root ?? leaf(null))).toEqual([pid(1), pid(2)]);
  });
});

describe('changes of no act of the user’s (§6.3 rule 3)', () => {
  it('another device’s document and Shared with me move autoMark; the user’s own changes never', () => {
    const ws = workspaces();
    const m0 = ws.autoMark;
    ws.adoptLayout(withShare());
    const m1 = ws.autoMark;
    expect(m1).toBeGreaterThan(m0);
    ws.reconcileShares(listed(share()));
    const m2 = ws.autoMark;
    expect(m2).toBeGreaterThan(m1);
    // The same list again changes nothing, and counts nothing.
    ws.reconcileShares(listed(share()));
    expect(ws.autoMark).toBe(m2);
    ws.setLayout('stack');
    ws.show(pid(1));
    ws.switchTo(wid(0));
    ws.close(pid(2));
    expect(ws.autoMark, 'a change of the user’s counted as another device’s').toBe(m2);
  });
});
