// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { describe, expect, it, vi } from 'vitest';
import type { ShareItem } from '@/api/types';
import type { Loaded } from '@/app-context';
import type { DashboardConfig } from '@/lib/config';
import { L, apane, app, layoutOf, machine, pid, row, shareId, terminal, tpane, wid } from '@/test-layout';
import { mergeLayouts } from './layout/merge';
import { leaf, leaves, panesOf, split, type Layout } from './layout/model';
import { writeElsewhere } from './persist';
import { shareItem, Workspaces } from './workspace';
import { V2 } from './workspace-format';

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

/** Not shown, so nothing connects. */
const workspaces = () =>
  new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', null, { panes: true });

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

const withShare = (sid = shareId(1)): Layout => ({
  workspaces: [{ id: wid(0), root: row(L(1), L(2)) }],
  panes: [tpane(1), apane(2, 2, 1, { share_id: sid })],
});

const tabOf = (ws: Workspaces, id: string) => ws.snapshot.tabs.find((t) => t.id === id);

describe('a share’s pane in the document', () => {
  it('adopted from another device it waits, unconnected, for Shared with me; then connects only through an active share of that very resource', () => {
    const ws = workspaces();
    ws.adoptLayout(withShare());
    const t = tabOf(ws, pid(2));
    expect(t?.guest?.shareId).toBe(shareId(1));
    expect(t?.idle, 'connectable before the list was read').toBe('unchecked');
    // A forged or stale share_id opens nothing.
    ws.reconcileShares(listed(share({ resource: app(3) })));
    expect(tabOf(ws, pid(2))?.idle, 'a share of another app opened this one').toBe('ended');
    ws.reconcileShares(listed(share({ machine_id: machine(2) })));
    expect(tabOf(ws, pid(2))?.idle, 'a share on another machine opened this one').toBe('ended');
    ws.reconcileShares(
      listed(share({ resource: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW', role: 'terminal.viewer' })),
    );
    expect(tabOf(ws, pid(2))?.idle, 'a terminal share opened an app').toBe('ended');
    ws.reconcileShares(listed());
    expect(tabOf(ws, pid(2))?.idle, 'a share not listed opened it').toBe('ended');
    ws.reconcileShares(listed(share()));
    const ok = tabOf(ws, pid(2));
    expect(ok).toMatchObject({ idle: 'ready', label: 'grafana', machineAlias: "Owner's nas" });
    expect(ok?.guest).toMatchObject({
      shareId: shareId(1),
      role: 'app.user',
      ownerName: 'Owner',
      ownerId: 'u_2',
    });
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

  it('another device’s document naming another share for the pane: a new pane, checked again, never the old connection', () => {
    const ws = workspaces();
    ws.adoptLayout(withShare());
    ws.reconcileShares(listed(share()));
    const before = tabOf(ws, pid(2));
    ws.adoptLayout(withShare(shareId(7)));
    const after = tabOf(ws, pid(2));
    expect(after).not.toBe(before);
    expect(after?.guest?.shareId).toBe(shareId(7));
    expect(after?.idle, 'the pane kept the other share’s access').toBe('ended');
  });
});

describe('a share listed but not active yet', () => {
  it('is pending, not ended, and connects once the share is active', () => {
    const ws = workspaces();
    ws.adoptLayout(withShare());
    ws.reconcileShares(listed(share({ state: 'accepted' })));
    expect(tabOf(ws, pid(2))?.idle).toBe('pending');
    ws.reconcileShares(listed(share()));
    expect(tabOf(ws, pid(2))?.idle).toBe('ready');
  });
});

describe('a share’s pane put in its own tab, then Use here', () => {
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

describe('openShared: one pane per shared resource', () => {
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
  /** Sets the connection's state as a revoke does. */
  const revoke = (ws: Workspaces, id: string) => {
    const c = tabOf(ws, id)?.conn as unknown as { snapshot: Record<string, unknown> };
    c.snapshot = { ...c.snapshot, revoked: true };
  };

  it('a second share of one terminal that lets the user do no more shows the pane there is: never a second pane the document drops and the next document closes', async () => {
    const ws = workspaces();
    const one = await ws.openShared(termShare(2), names);
    const two = await ws.openShared(termShare(1), names);
    expect(two, 'a second pane of one terminal').toBe(one);
    expect(ws.snapshot.tabs.filter((t) => t.ref.id === T)).toHaveLength(1);
    expect(ws.toLayout().panes.map((p) => p.id)).toEqual([one]);
    // Another device's document as this one stands: the pane stays, connected.
    const conn = tabOf(ws, one)?.conn;
    ws.adoptLayout(ws.toLayout());
    expect(tabOf(ws, one)?.conn).toBe(conn);
  });

  it('Open on Can type, the pane through View only shown: it moves to the share opened, in its place', async () => {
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

  it('a give waiting for a pane closed goes with it', async () => {
    const ws = workspaces();
    const one = await ws.openShared(termShare(1), names);
    ws.show(one);
    expect(ws.wantsKeys()).toBe(one);
    ws.close(one);
    expect(ws.wantsKeys()).toBeNull();
  });

  it('an app’s pane whose access ended is not the answer: the new share’s pane takes its place', async () => {
    const ws = workspaces();
    const old = await ws.openShared(share(), appNames);
    revoke(ws, old);
    const fresh = await ws.openShared(share({ id: shareId(2) }), appNames);
    expect(fresh, 'Open on the new share brought back the ended pane').not.toBe(old);
    expect(tabOf(ws, old)).toBeUndefined();
    expect(tabOf(ws, fresh)?.guest?.shareId).toBe(shareId(2));
    expect(ws.snapshot.panes).toContain(fresh);
    expect(ws.toLayout().panes.map((p) => [p.id, p.share_id])).toEqual([[fresh, shareId(2)]]);
  });

  it('an app’s pane still open through another share is shown', async () => {
    const ws = workspaces();
    const one = await ws.openShared(share(), appNames);
    expect(await ws.openShared(share({ id: shareId(2) }), appNames)).toBe(one);
  });

  it('Version 1: Shared with me never changes a guest tab', async () => {
    const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', null, {
      panes: false,
    });
    const a = await ws.openShared(share(), appNames);
    const t = tabOf(ws, a);
    ws.reconcileShares(listed(share({ state: 'revoked' })));
    ws.reconcileShares(listed());
    expect(tabOf(ws, a)).toBe(t);
  });
});

describe('openShared from a blank pane', () => {
  const T = 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9T6';
  const s = share({ resource: T, resource_label: 'deploy', role: 'terminal.typist', upstream: undefined });
  const names = { label: 'deploy', machine: "Owner's nas", owner: 'Owner' };
  const panesIn = (ws: Workspaces, w: string) => {
    const r = ws.toLayout().workspaces.find((x) => x.id === w)?.root;
    return r === undefined ? [] : leaves(r).map((x) => x.pane);
  };

  // A workspace holds at most one blank pane (normalise keeps one empty leaf, and a split is refused
  // while there is one), and a pane opened without a place fills it: the blank pane chosen from.
  it('fills that very pane, where it stands, and adds none', async () => {
    const ws = workspaces();
    ws.adoptLayout(layoutOf(row(L(1), L(null), L(2))));
    const id = await ws.openShared(s, names);
    expect(panesIn(ws, wid(0))).toEqual([pid(1), id, pid(2)]);
    expect(ws.toLayout().panes).toHaveLength(3);
  });

  it('a share already open elsewhere is shown there, and the blank pane is left as it was', async () => {
    const ws = workspaces();
    const id = await ws.openShared(s, names);
    ws.adoptLayout({
      ...ws.toLayout(),
      workspaces: [...ws.toLayout().workspaces, { id: wid(9), root: row(L(null)) }],
    });
    ws.switchTo(wid(9));
    expect(await ws.openShared(s, names)).toBe(id);
    expect(panesIn(ws, wid(9))).toEqual([null]);
    expect(ws.toLayout().panes).toHaveLength(1);
  });
});

describe('one terminal opened on two pages before either read the other', () => {
  const T = shareItem(share({ role: 'terminal.typist', resource: terminal(1) }), 'shell');
  const open = (ws: Workspaces) => ws.open(machine(1), 'nas', T);

  it('the merge keeps the frame each has', async () => {
    const [one, two] = [workspaces(), workspaces()];
    await open(one);
    const id = await open(two);
    const t = tabOf(two, id);
    const merged = mergeLayouts(V2.empty, two.toLayout(), one.toLayout()).layout;
    two.adoptLayout(merged);
    expect(merged.panes).toHaveLength(1);
    expect(tabOf(two, merged.panes[0]?.id ?? '')).toBe(t);
    expect(t?.conn?.close).not.toHaveBeenCalled();
  });

  it('an app opened is one pane on both pages; one more beside it and a shared terminal have an ID of their own on each page', async () => {
    const [one, two] = [workspaces(), workspaces()];
    const A = shareItem(share(), 'grafana');
    const [a1, a2] = [await one.open(machine(1), 'nas', A), await two.open(machine(1), 'nas', A)];
    expect(a1).toBe(a2);
    expect(await one.beside(a1, machine(1), 'nas', A)).not.toBe(await two.beside(a2, machine(1), 'nas', A));
    const s = share({ id: shareId(3), role: 'terminal.typist', resource: terminal(4) });
    const names = { label: 'shell', machine: "Owner's nas", owner: 'Owner' };
    expect(await one.openShared(s, names)).not.toBe(await two.openShared(s, names));
  });

  it('one started from a pane goes beside it on the side asked for', async () => {
    const ws = workspaces();
    const first = await open(ws);
    const roots = () => ws.toLayout().workspaces.map((w) => ('dir' in w.root ? w.root.dir : null));
    await ws.beside(first, machine(1), 'nas', shareItem(share(), 'grafana'), undefined, 'bottom');
    expect(roots()).toEqual(['column']);
  });

  it('closed and opened again it is another pane, which a close stored elsewhere leaves alone', async () => {
    const ws = workspaces();
    const was = await open(ws);
    const stored = ws.toLayout();
    ws.close(was);
    const id = await open(ws);
    expect(id).not.toBe(was);
    ws.adoptLayout(mergeLayouts(stored, ws.toLayout(), V2.empty).layout);
    expect(tabOf(ws, id)?.conn?.close).not.toHaveBeenCalled();
  });

  it('so is one that came from the other page, closed and opened again here', async () => {
    const [one, two] = [workspaces(), workspaces()];
    const was = await open(one);
    two.adoptLayout(one.toLayout());
    two.close(was);
    expect(await open(two)).not.toBe(was);
  });

  it.each(['the same ID', 'another ID'])(
    'adopted with %s while its own frame was on the way, it is there once, and no lock is left held',
    async (with_) => {
      let held = 0;
      vi.stubGlobal('navigator', {
        ...navigator,
        locks: {
          request: async (_name: string, _o: object, fn: () => Promise<void>) => {
            held++;
            await fn();
            held--;
          },
        },
      });
      try {
        const [one, two] = [workspaces(), workspaces()];
        await open(one);
        const stored = with_ === 'the same ID' ? one.toLayout() : layoutOf(L(1));
        one.closeAll();
        await vi.waitFor(() => expect(held).toBe(0));
        const opening = open(two);
        two.adoptLayout(stored);
        const id = await opening;
        expect(id).toBe(stored.panes[0]?.id);
        expect(two.snapshot.tabs.map((t) => t.id)).toEqual([id]);
        await vi.waitFor(() => expect(held).toBe(0));
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
});

describe('the current workspace', () => {
  it('is the one this browser showed last, at the next load', () => {
    const page = () =>
      new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', localStorage);
    const before = page();
    before.adoptLayout(layoutOf(L(1), L(2)));
    before.switchTo(wid(1));
    const after = page();
    after.adoptLayout(layoutOf(L(1), L(2)));
    expect(after.currentWorkspace).toBe(wid(1));
    localStorage.clear();
  });

  it('with none, an app opened makes one and it is current; the app closed, there is none', async () => {
    const ws = workspaces();
    ws.adoptLayout({ workspaces: [], panes: [] });
    const id = await ws.openShared(share(), { label: 'grafana', machine: 'nas', owner: 'Alice' });
    expect(ws.toLayout().workspaces.map((w) => [w.id, w.root])).toEqual([[ws.currentWorkspace, leaf(id)]]);
    expect(ws.shownPanes()).toEqual([id]);
    ws.closeLeaf(id);
    expect(ws.snapshot).toMatchObject({ tabs: [], tiles: { workspaces: [], current: null } });
    expect(ws.currentWorkspace).toBe('');
    expect(ws.shownPanes()).toEqual([]);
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

  it('a merge that puts the selected pane in another page’s workspace, in place of this one’s, is followed there', async () => {
    const T = (n: number) => shareItem(share({ role: 'terminal.typist', resource: terminal(n) }), 'shell');
    const [one, two] = [workspaces(), workspaces()];
    for (const n of [2, 3, 1]) await one.open(machine(1), 'nas', T(n));
    const id = await two.open(machine(1), 'nas', T(1));
    two.adoptLayout(mergeLayouts(V2.empty, two.toLayout(), one.toLayout()).layout);
    expect(two.shownPanes()).toEqual([id]);
  });

  it.each([false, true])('it is the selected one there, and in sight; another zoomed there: %s', (zoomed) => {
    const ws = workspaces();
    ws.adoptLayout(layoutOf(row(L(1), L(2)), L(3)));
    if (zoomed) ws.zoom(pid(1));
    ws.show(pid(3));
    ws.adoptLayout(layoutOf(row(L(1), L(2), L(3))));
    expect(ws.snapshot.tiles?.selected).toBe(pid(3));
    expect(ws.shownPanes()).toContain(pid(3));
  });

  it('a pane another page moved away is not followed out of a workspace that stays', () => {
    const ws = workspaces();
    ws.adoptLayout(layoutOf(row(L(1), L(2)), L(3)));
    ws.select(pid(2));
    ws.adoptLayout(layoutOf(L(1), row(L(3), L(2))));
    expect(ws.currentWorkspace).toBe(wid(0));
  });
});

describe('the hold', () => {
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

describe('the panes shown', () => {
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
});

describe('changes of no act of the user’s', () => {
  it('another device’s document and Shared with me move autoMark; the user’s own changes never', () => {
    const ws = workspaces();
    const m0 = ws.autoMark;
    ws.adoptLayout(withShare());
    const m1 = ws.autoMark;
    expect(m1).toBeGreaterThan(m0);
    ws.reconcileShares(listed(share()));
    const m2 = ws.autoMark;
    expect(m2).toBeGreaterThan(m1);
    ws.reconcileShares(listed(share()));
    expect(ws.autoMark).toBe(m2);
    ws.setLayout('stack');
    ws.show(pid(1));
    ws.switchTo(wid(0));
    ws.close(pid(2));
    expect(ws.autoMark, 'a change of the user’s counted as another device’s').toBe(m2);
  });
});
