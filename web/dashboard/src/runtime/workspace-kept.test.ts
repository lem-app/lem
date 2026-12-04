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

// The workspace as the control plane keeps it (toDoc, adopt): what goes in
// the document and what is adopted from it; adopted tabs connect only when
// shown, once the inventory has confirmed them; a narrow screen shows one
// pane and keeps the layout; two tabs on one resource, each with its own
// identity, frame and connection. The rail's state stays in this browser.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppItem, MachineSummary, ResourceListResponse, TerminalItem } from '@/api/types';
import type { Loaded } from '@/app-context';
import type { DashboardConfig } from '@/lib/config';
import { stamp } from '@/lib/stamp';
import { forgetWorkspaces, railKey } from './persist';
import {
  FULL_NOTICE,
  PLACEHOLDER,
  Workspace,
  WorkspaceFull,
  type InventoryState,
  type Tab,
} from './workspace';
import { EMPTY_DOC, MAX_TABS, type WorkspaceDoc } from './workspace-doc';

// Every connection made, by the resource it is for.
const { made } = vi.hoisted(() => ({ made: [] as string[] }));
vi.mock('./connection', () => ({
  ResourceConnection: class {
    close = vi.fn();
    constructor(d: { resource: { ref: { id: string } } }) {
      made.push(d.resource.ref.id);
    }
  },
}));
vi.mock('@lem/runtime/lem-label.js', () => ({
  resourceOrigin: async () => 'https://rexample.u.lem.test',
  originCore: async () => 'example',
}));

const CFG = {
  cpOrigin: 'https://app.lem.test',
  originSuffix: 'u.lem.test',
  originPort: '',
  build: 'b',
} as unknown as DashboardConfig;

const term = (id: string, state: TerminalItem['state'] = 'running'): TerminalItem => ({
  ref: { kind: 'terminal', id },
  label: id,
  created_at: 0,
  updated_at: 0,
  state,
  attached: 0,
});
const A = term('trm_a');
const C = term('trm_c');
const APP: AppItem = {
  ref: { kind: 'app', id: 'app_1' },
  label: 'web',
  created_at: 0,
  updated_at: 0,
  upstream: { kind: 'loopback', port: 8080, family: 'v4' },
  published: true,
  reachability: 'reachable',
};
const ALPHA: MachineSummary = {
  machine_id: 'm_1',
  alias: 'alpha',
  status: 'active',
  online: true,
  key_version: 1,
};

const list = (items: (TerminalItem | AppItem)[]): Loaded<ResourceListResponse> => ({
  state: 'ok',
  value: { machine_id: 'm_1', state_id: 's', seq: 1, resources: items, unknown: [] },
});
/** An inventory read now (after any adoption so far): its stamps are new. */
const fresh = (x: Pick<InventoryState, 'machines' | 'resources'>): InventoryState => ({
  ...x,
  machinesRead: stamp(),
  read: Object.fromEntries(Object.keys(x.resources).map((k) => [k, stamp()])),
});
/** The inventory, read now: machine `m` (ALPHA) listing `items`. */
const inv = (items: (TerminalItem | AppItem)[], m: MachineSummary = ALPHA): InventoryState =>
  fresh({
    machines: { state: 'ok', value: [m] },
    resources: m.status === 'active' ? { m_1: list(items) } : {},
  });
const page = (user = 'u_1') => new Workspace(CFG, {} as never, {} as never, user);
const ids = (w: Workspace) => w.snapshot.tabs.map((t) => t.ref.id);
const idle = (w: Workspace) => w.snapshot.tabs.map((t) => t.idle);
const flush = () => new Promise((r) => setTimeout(r, 0));
const conn = (t: Tab | undefined) => {
  if (t?.conn == null) throw new Error('no connection');
  return t.conn;
};
const itemOf = (w: Workspace, id: string) => {
  const item = w.snapshot.tabs.find((t) => t.id === id)?.item;
  if (item == null) throw new Error('no item');
  return item;
};
/** A page that has adopted `doc`, as one reading it from the control plane. */
const adopted = (doc: WorkspaceDoc) => {
  const w = page();
  w.adopt(doc);
  return w;
};
const tdoc = (id: string) => ({ id, machine_id: 'm_1', kind: 'terminal' as const, ref: `trm_${id}` });

/** A workspace with three tabs, opened in this order: a, the app, c. */
async function three() {
  const ws = page();
  const a = await ws.open('m_1', 'alpha', A);
  const b = await ws.open('m_1', 'alpha', APP);
  const c = await ws.open('m_1', 'alpha', C);
  return { ws, a, b, c };
}

/** Stored by another page: a, the app, c; split, c left and a right; adopted by a new page. */
async function keptThree() {
  const { ws, a, c } = await three();
  ws.setLayout('split');
  ws.setFocus(1);
  ws.show(a);
  ws.setFocus(0);
  ws.show(c);
  expect(ws.snapshot.panes).toEqual([c, a]);
  made.length = 0;
  return adopted(ws.toDoc());
}

beforeEach(() => {
  localStorage.clear();
  made.length = 0;
});

describe('The workspace document', () => {
  it('holds the tabs (own ID and resource), the panes, the layout and the focus; nothing else', async () => {
    const { ws, a, b, c } = await three();
    ws.setLayout('split');
    ws.setFocus(1);
    ws.show(a);
    ws.setRail(false);
    ws.maximize(a);
    expect(ws.toDoc()).toEqual({
      v: 1,
      tabs: [
        { id: a, machine_id: 'm_1', kind: 'terminal', ref: 'trm_a' },
        { id: b, machine_id: 'm_1', kind: 'app', ref: 'app_1' },
        { id: c, machine_id: 'm_1', kind: 'terminal', ref: 'trm_c' },
      ],
      layout: 'split',
      panes: [c, a],
      focus: 1,
    } satisfies WorkspaceDoc);
    // A tab's own ID: 16 random bytes, base64url, one per tab.
    for (const id of [a, b, c]) expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(JSON.stringify(ws.toDoc())).not.toContain('alpha');
    expect(JSON.stringify(ws.toDoc())).not.toContain('web');
  });

  it('adopted by a new page: the same tabs, by their IDs, idle and named by placeholders; nothing connects', async () => {
    const { ws, a, c } = await three();
    ws.setLayout('split');
    ws.setFocus(1);
    ws.show(a);
    made.length = 0;
    const again = adopted(ws.toDoc());
    const v = again.snapshot;
    expect(v.tabs.map((t) => t.id)).toEqual(ws.snapshot.tabs.map((t) => t.id));
    expect(ids(again)).toEqual(['trm_a', 'app_1', 'trm_c']);
    expect(v.tabs.map((t) => [t.idle, t.conn, t.host, t.label, t.machineAlias])).toEqual([
      ['unchecked', null, null, PLACEHOLDER.terminal, PLACEHOLDER.alias],
      ['unchecked', null, null, PLACEHOLDER.app, PLACEHOLDER.alias],
      ['unchecked', null, null, PLACEHOLDER.terminal, PLACEHOLDER.alias],
    ]);
    expect(v).toMatchObject({ panes: [c, a], layout: 'split', focus: 1, full: null });
    expect(made).toEqual([]);
    expect(again.toDoc()).toEqual(ws.toDoc());
  });

  it('closing a tab takes it out of the document', async () => {
    const { ws, a, b, c } = await three();
    ws.close(b);
    expect(ws.toDoc().tabs.map((t) => t.id)).toEqual([a, c]);
    ws.close(a);
    ws.close(c);
    expect(ws.toDoc()).toEqual({ v: 1, tabs: [], layout: 'single', panes: ['', ''], focus: 0 });
  });

  it('adopting a newer document: tabs closed there close here, new ones come idle, the rest follows', async () => {
    const { ws, a, b, c } = await three();
    const elsewhere = adopted(ws.toDoc());
    elsewhere.close(a);
    const fresh = 'NEWTAB_from_another_device';
    elsewhere.adopt({
      ...elsewhere.toDoc(),
      tabs: [{ id: fresh, machine_id: 'm_1', kind: 'app', ref: 'app_9' }, ...elsewhere.toDoc().tabs],
      layout: 'stack',
      panes: [b, fresh],
      focus: 1,
    });
    const closedA = ws.snapshot.tabs.find((t) => t.id === a);
    const keptB = ws.snapshot.tabs.find((t) => t.id === b);
    ws.adopt(elsewhere.toDoc());
    expect(ws.snapshot.tabs.map((t) => t.id)).toEqual([fresh, b, c]);
    expect(conn(closedA).close).toHaveBeenCalledWith('user');
    // A tab this page has keeps its frame and connection.
    expect(ws.snapshot.tabs.find((t) => t.id === b)).toBe(keptB);
    expect(conn(keptB).close).not.toHaveBeenCalled();
    expect(ws.snapshot.tabs[0]).toMatchObject({
      idle: 'unchecked',
      conn: null,
      ref: { kind: 'app', id: 'app_9' },
    });
    expect(ws.snapshot).toMatchObject({ layout: 'stack', panes: [b, fresh], focus: 1 });
  });

  it('a document that is not consistent is made so: no tab twice, panes only of its tabs, one pane in single', () => {
    const w = adopted({
      v: 1,
      tabs: [tdoc('tab_one_1'), tdoc('tab_one_1'), tdoc('tab_two_2'), { ...tdoc('bad'), id: 'x' }],
      layout: 'single',
      panes: ['tab_two_2', 'tab_one_1'],
      focus: 1,
    });
    expect(w.snapshot.tabs.map((x) => x.id)).toEqual(['tab_one_1', 'tab_two_2']);
    expect(w.snapshot).toMatchObject({ panes: ['tab_two_2', null], focus: 0 });
    const s = adopted({
      v: 1,
      tabs: [tdoc('tab_one_1')],
      layout: 'split',
      panes: ['tab_one_1', 'tab_one_1'],
      focus: 0,
    });
    expect(s.snapshot.panes).toEqual(['tab_one_1', null]);
    const u = adopted({
      v: 1,
      tabs: [tdoc('tab_one_1')],
      layout: 'split',
      panes: ['gone_tab_9', 'tab_one_1'],
      focus: 0,
    });
    expect(u.snapshot.panes).toEqual([null, 'tab_one_1']);
  });

  it('nothing is adopted once the workspace is closed', async () => {
    const { ws } = await three();
    const doc = ws.toDoc();
    ws.closeAll();
    ws.adopt(doc);
    expect(ws.snapshot.tabs).toEqual([]);
  });
});

describe("The rail's state: this browser's, per user", () => {
  it('kept per user, and shown unless hidden', () => {
    const w = page();
    expect(w.snapshot.rail).toBe(true);
    w.setRail(false);
    expect(localStorage.getItem(railKey('u_1'))).toBe('hidden');
    expect(page().snapshot.rail).toBe(false);
    expect(page('u_2').snapshot.rail).toBe(true);
    page().setRail(true);
    expect(localStorage.getItem(railKey('u_1'))).toBeNull();
  });

  it("forgetWorkspaces removes every user's, or every one but the user's, and nothing else", () => {
    page('u_1').setRail(false);
    page('u_2').setRail(false);
    localStorage.setItem('lem.origins.v1', '[]');
    forgetWorkspaces(localStorage, 'u_2');
    expect(localStorage.getItem(railKey('u_1'))).toBeNull();
    expect(localStorage.getItem(railKey('u_2'))).toBe('hidden');
    forgetWorkspaces(localStorage);
    expect(Object.keys(localStorage).filter((k) => k.startsWith('lem.workspace'))).toEqual([]);
    expect(localStorage.getItem('lem.origins.v1')).toBe('[]');
  });

  it('a storage that refuses keeps nothing and breaks nothing', () => {
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    try {
      const ws = page();
      expect(ws.snapshot.rail).toBe(true);
      ws.setRail(false);
      expect(ws.snapshot.rail).toBe(false);
    } finally {
      get.mockRestore();
      set.mockRestore();
    }
  });

  it('nothing is written once the workspace is closed (sign-out removes what was)', () => {
    const ws = page();
    ws.closeAll();
    ws.setRail(false);
    expect(localStorage.getItem(railKey('u_1'))).toBeNull();
  });
});

describe('A narrow screen', () => {
  it('connects and shows only the focused pane, moves the focus rather than the tabs, and keeps the layout', async () => {
    const w = await keptThree(); // split: c left (focused), a right
    const [ta, tb, tc] = w.snapshot.tabs.map((t) => t.id);
    w.setNarrow(true);
    w.reconcile(inv([A, APP, C]));
    w.setShown(true);
    await flush();
    expect(made).toEqual(['trm_c']);
    // The tab in the right pane: the focus goes there, the panes stay.
    w.show(ta ?? '');
    await flush();
    expect(w.snapshot).toMatchObject({ layout: 'split', panes: [tc, ta], focus: 1 });
    expect(made).toEqual(['trm_c', 'trm_a']);
    // A tab in no pane goes into the focused one; the layout stays split.
    w.show(tb ?? '');
    expect(w.toDoc()).toMatchObject({ layout: 'split', panes: [tc, tb], focus: 1 });
  });
});

describe('Workspace: renames', () => {
  it('a renamed terminal and machine rename every tab, framed or not, and the frame names; nothing reconnects', async () => {
    const { ws, a, c } = await three();
    made.length = 0;
    const frame = (id: string) => ws.snapshot.tabs.find((t) => t.id === id)?.host?.el;
    expect(frame(a)?.getAttribute('title')).toBe('Terminal: trm_a');
    ws.reconcile(inv([{ ...A, label: 'build logs' }, APP, C], { ...ALPHA, alias: 'workstation' }));
    const tab = ws.snapshot.tabs.find((t) => t.id === a);
    expect(tab).toMatchObject({ label: 'build logs', machineAlias: 'workstation' });
    expect(frame(a)?.getAttribute('title')).toBe('Terminal: build logs');
    expect(ws.snapshot.tabs.find((t) => t.id === c)).toMatchObject({
      label: 'trm_c',
      machineAlias: 'workstation',
    });
    expect(made).toEqual([]);
    expect(conn(tab).close).not.toHaveBeenCalled();
    // Adopted elsewhere: the idle tabs take the names too.
    const w = adopted(ws.toDoc());
    w.reconcile(inv([{ ...A, label: 'build logs' }, APP, C], { ...ALPHA, alias: 'workstation' }));
    expect(w.snapshot.tabs.map((t) => `${t.label} on ${t.machineAlias}`)).toEqual([
      'build logs on workstation',
      'web on workstation',
      'trm_c on workstation',
    ]);
  });
});

describe('Workspace restore: lazy connect and reconcile', () => {
  it('only the tabs shown in a pane connect, once confirmed and once the workspace page is shown', async () => {
    const w = await keptThree();
    w.reconcile(inv([A, APP, C]));
    await flush();
    expect(made).toEqual([]); // the workspace page is not shown
    w.setShown(true);
    await flush();
    expect([...made].sort()).toEqual(['trm_a', 'trm_c']);
    expect(idle(w)).toEqual([null, 'ready', null]);
    // The app connects when it is shown.
    const app = w.snapshot.tabs[1]?.id ?? '';
    w.show(app);
    await flush();
    expect([...made].sort()).toEqual(['app_1', 'trm_a', 'trm_c']);
    w.show(app);
    await flush();
    expect(made).toHaveLength(3);
  });

  it('one pane: only its tab connects; full screen connects only the tab it shows', async () => {
    const { ws } = await three();
    expect(ws.snapshot.layout).toBe('single');
    made.length = 0;
    const w = adopted(ws.toDoc());
    w.reconcile(inv([A, APP, C]));
    w.setShown(true);
    await flush();
    expect(made).toEqual(['trm_c']);
    w.maximize(w.snapshot.tabs[0]?.id ?? '');
    await flush();
    expect(made).toEqual(['trm_c', 'trm_a']);
  });

  it('shown before the inventory answers: nothing connects until it confirms', async () => {
    const w = await keptThree();
    w.setShown(true);
    await flush();
    expect(made).toEqual([]);
    w.reconcile(fresh({ machines: { state: 'loading' }, resources: {} }));
    w.reconcile(
      fresh({ machines: { state: 'ok', value: [ALPHA] }, resources: { m_1: { state: 'loading' } } }),
    );
    await flush();
    expect(made).toEqual([]);
    expect(idle(w)).toEqual(['unchecked', 'unchecked', 'unchecked']);
    w.reconcile(inv([A, APP, C]));
    await flush();
    expect([...made].sort()).toEqual(['trm_a', 'trm_c']);
  });

  it('a page hidden again connects nothing more', async () => {
    const w = await keptThree();
    w.reconcile(inv([A, APP, C]));
    w.setShown(true);
    await flush();
    w.setShown(false);
    w.show(w.snapshot.tabs[1]?.id ?? '');
    await flush();
    expect(made).not.toContain('app_1');
  });

  it('a resource gone or ended is dropped quietly, and leaves the document', async () => {
    const w = await keptThree();
    w.setShown(true);
    // trm_c exited, the app was deleted.
    w.reconcile(inv([A, term('trm_c', 'exited')]));
    await flush();
    expect(ids(w)).toEqual(['trm_a']);
    expect(w.snapshot.panes).toEqual([null, w.snapshot.tabs[0]?.id]);
    expect(made).toEqual(['trm_a']);
    expect(w.toDoc().tabs.map((t) => t.ref)).toEqual(['trm_a']);
  });

  it('a removed or unknown machine drops its tabs', async () => {
    let w = await keptThree();
    w.reconcile(inv([A, APP, C], { ...ALPHA, status: 'revoked', online: false }));
    expect(ids(w)).toEqual([]);
    w = await keptThree();
    w.reconcile(fresh({ machines: { state: 'ok', value: [] }, resources: {} }));
    expect(ids(w)).toEqual([]);
    expect(made).toEqual([]);
  });

  it('an offline machine: its tabs stay, say so and connect nothing; back online, the shown ones connect', async () => {
    const w = await keptThree();
    w.setShown(true);
    w.reconcile(inv([A, APP, C], { ...ALPHA, online: false }));
    await flush();
    expect(idle(w)).toEqual(['offline', 'offline', 'offline']);
    expect(made).toEqual([]);
    // Back, its list being read: still nothing.
    w.reconcile(
      fresh({ machines: { state: 'ok', value: [ALPHA] }, resources: { m_1: { state: 'loading' } } }),
    );
    await flush();
    expect(idle(w)).toEqual(['unchecked', 'unchecked', 'unchecked']);
    expect(made).toEqual([]);
    w.reconcile(inv([A, APP, C]));
    await flush();
    expect([...made].sort()).toEqual(['trm_a', 'trm_c']);
  });

  it("a machine whose list cannot be read: its tabs wait ('unknown'), nothing connects", async () => {
    const w = await keptThree();
    w.setShown(true);
    w.reconcile(
      fresh({
        machines: { state: 'ok', value: [ALPHA] },
        resources: { m_1: { state: 'error', message: 'no' } },
      }),
    );
    await flush();
    expect(idle(w)).toEqual(['unknown', 'unknown', 'unknown']);
    expect(made).toEqual([]);
  });

  it('a tab connected is left alone when its machine goes offline or its resource leaves the list', async () => {
    const w = await keptThree();
    w.reconcile(inv([A, APP, C]));
    w.setShown(true);
    await flush();
    w.reconcile(inv([], { ...ALPHA, online: false }));
    expect(idle(w)).toEqual([null, 'offline', null]);
    // Back with an empty list: the app, never connected, goes; the others stay.
    w.reconcile(inv([]));
    expect(ids(w)).toEqual(['trm_a', 'trm_c']);
    expect(idle(w)).toEqual([null, null]);
    for (const t of w.snapshot.tabs) expect(conn(t).close).not.toHaveBeenCalled();
  });

  it('takes the alias and the name as listed now, in place of the placeholders', async () => {
    const w = await keptThree();
    expect(w.snapshot.tabs[0]).toMatchObject({
      label: PLACEHOLDER.terminal,
      machineAlias: PLACEHOLDER.alias,
    });
    w.reconcile(inv([{ ...A, label: 'renamed' }, APP, C], { ...ALPHA, alias: 'alpha-2' }));
    expect(w.snapshot.tabs.map((t) => `${t.label}@${t.machineAlias}`)).toEqual([
      'renamed@alpha-2',
      'web@alpha-2',
      'trm_c@alpha-2',
    ]);
  });

  it('opening a resource of the document from a list shows its tab: no second tab', async () => {
    const w = await keptThree();
    w.reconcile(inv([A, APP, C]));
    const app = w.snapshot.tabs[1]?.id;
    expect(await w.open('m_1', 'alpha', APP)).toBe(app);
    expect(w.snapshot.tabs).toHaveLength(3);
    w.setShown(true);
    await flush();
    expect(made).toContain('app_1');
  });

  it('a tab closed while it is being framed leaves no connection behind', async () => {
    const w = await keptThree();
    w.reconcile(inv([A, APP, C]));
    w.setShown(true);
    const left = w.snapshot.panes[0] ?? '';
    w.close(left); // before its frame's origin is computed
    await flush();
    expect(made).toEqual(['trm_a']);
  });

  it('sign-out stops a restore under way', async () => {
    const w = await keptThree();
    w.reconcile(inv([A, APP, C]));
    w.setShown(true);
    w.closeAll();
    await flush();
    expect(made).toEqual([]);
    expect(w.snapshot.tabs).toEqual([]);
  });
});

describe('Workspace: two tabs on one resource', () => {
  it('beside opens another tab onto the same app, next to its tab, in its pane', async () => {
    const { ws, a, b, c } = await three();
    ws.setLayout('split');
    ws.setFocus(1);
    ws.show(b);
    ws.setFocus(0);
    expect(ws.snapshot.panes).toEqual([c, b]);
    const d = await ws.beside(b, 'm_1', 'alpha', itemOf(ws, b));
    expect(d).not.toBe(b);
    expect(ws.snapshot.tabs.map((t) => t.id)).toEqual([a, b, d, c]);
    expect(ids(ws)).toEqual(['trm_a', 'app_1', 'app_1', 'trm_c']);
    // In the pane of the tab whose + was pressed, which now has the focus.
    expect(ws.snapshot).toMatchObject({ panes: [c, d], focus: 1 });
    // Its own frame and connection, made after the others.
    const two = ws.snapshot.tabs.filter((t) => t.ref.id === 'app_1');
    expect(new Set(two.map((t) => t.conn)).size).toBe(2);
    expect(new Set(two.map((t) => t.host)).size).toBe(2);
    expect(made.filter((r) => r === 'app_1')).toHaveLength(2);
    expect(Math.max(...ws.snapshot.tabs.map((t) => t.seq))).toBe(ws.snapshot.tabs[2]?.seq);
    // Both in the document, in the strip's order, each by its own ID.
    expect(ws.toDoc().tabs.map((t) => t.ref)).toEqual(['trm_a', 'app_1', 'app_1', 'trm_c']);
    expect(ws.toDoc().panes).toEqual([c, d]);
    // And both come back, each its own tab.
    const again = adopted(ws.toDoc());
    expect(ids(again)).toEqual(['trm_a', 'app_1', 'app_1', 'trm_c']);
    expect(new Set(again.snapshot.tabs.map((t) => t.id)).size).toBe(4);
  });

  it('opening it from a list shows a tab of it (the focused pane first); it never makes a third', async () => {
    const { ws, b, c } = await three();
    const d = await ws.beside(c, 'm_1', 'alpha', itemOf(ws, b));
    ws.show(c);
    expect(await ws.open('m_1', 'alpha', APP)).toBe(b);
    ws.show(d);
    expect(await ws.open('m_1', 'alpha', APP)).toBe(d);
    expect(ws.snapshot.tabs).toHaveLength(4);
  });

  it('closing one leaves the other, with its connection', async () => {
    const { ws, b } = await three();
    const d = await ws.beside(b, 'm_1', 'alpha', itemOf(ws, b));
    const other = ws.snapshot.tabs.find((t) => t.id === d);
    ws.close(b);
    expect(conn(other).close).not.toHaveBeenCalled();
    expect(ws.snapshot.tabs.map((t) => t.id)).toContain(d);
    expect(ids(ws)).toContain('app_1');
  });

  it('a second press while the first waits is the same tab', async () => {
    const { ws, b } = await three();
    const item = itemOf(ws, b);
    const [x, y] = await Promise.all([
      ws.beside(b, 'm_1', 'alpha', item),
      ws.beside(b, 'm_1', 'alpha', item),
    ]);
    expect(x).toBe(y);
    expect(ws.snapshot.tabs).toHaveLength(4);
  });
});

describe('A tab adopted after the inventory was read', () => {
  it('is not dropped on that older read: it waits unchecked and a fresh read is asked for, once; a fresh read drops it', () => {
    const w = page();
    const asked: (string | null)[] = [];
    w.setRefetch((m) => asked.push(m));
    // The inventory, read before another device opened trm_new.
    const old = inv([A]);
    w.reconcile(old);
    w.adopt({
      ...EMPTY_DOC,
      tabs: [
        { ...tdoc('tab_aaaa'), ref: 'trm_a' },
        { ...tdoc('tab_newt'), ref: 'trm_new' },
      ],
      panes: ['tab_aaaa', ''],
    });
    expect(ids(w)).toEqual(['trm_a', 'trm_new']);
    expect(idle(w)).toEqual(['ready', 'unchecked']);
    expect(asked).toEqual(['m_1']);
    // That same older read again (any re-render): still kept, not asked again.
    w.reconcile(old);
    expect(ids(w)).toEqual(['trm_a', 'trm_new']);
    expect(asked).toEqual(['m_1']);
    expect(w.toDoc().tabs.map((t) => t.ref)).toEqual(['trm_a', 'trm_new']);
    // A read made after it was adopted, without it: it goes.
    w.reconcile(inv([A]));
    expect(ids(w)).toEqual(['trm_a']);
  });

  it('on a machine missing from an older read of the machines: kept, and the machines are read again', () => {
    const w = page();
    const asked: (string | null)[] = [];
    w.setRefetch((m) => asked.push(m));
    w.reconcile(inv([A]));
    // Enrolled elsewhere a moment ago: m_2 is not in the machines read.
    w.adopt({ ...EMPTY_DOC, tabs: [{ id: 'tab_m2m2', machine_id: 'm_2', kind: 'terminal', ref: 'trm_z' }] });
    expect(ids(w)).toEqual(['trm_z']);
    expect(asked).toEqual([null]);
    // Read again, still not there: it goes.
    w.reconcile(inv([A]));
    expect(ids(w)).toEqual([]);
  });

  it('a read wanted while no one could ask for it (the workspace view not mounted) is asked for once someone can', () => {
    const w = page();
    const old = inv([A]);
    w.reconcile(old);
    w.adopt({ ...EMPTY_DOC, tabs: [{ ...tdoc('tab_newt'), ref: 'trm_new' }] });
    expect(idle(w)).toEqual(['unchecked']);
    const asked: (string | null)[] = [];
    w.setRefetch((m) => asked.push(m));
    expect(asked).toEqual(['m_1']);
    // Asked once: neither the same older read nor setting the hook again asks again.
    w.reconcile(old);
    w.setRefetch(null);
    w.setRefetch((m) => asked.push(m));
    expect(asked).toEqual(['m_1']);
  });
});

describe('At most 50 tabs', () => {
  it('an open past the cap is refused and said; none is dropped; closing one makes room', async () => {
    const tabs = Array.from({ length: MAX_TABS }, (_, i) => ({
      ...tdoc(`tab_${String(i).padStart(4, '0')}`),
      ref: `trm_${i}`,
    }));
    const w = adopted({ ...EMPTY_DOC, tabs });
    await expect(w.open('m_1', 'alpha', A)).rejects.toBeInstanceOf(WorkspaceFull);
    const first = w.snapshot.tabs[0]?.id ?? '';
    await expect(w.beside(first, 'm_1', 'alpha', A)).rejects.toBeInstanceOf(WorkspaceFull);
    expect(w.snapshot.tabs).toHaveLength(MAX_TABS);
    expect(w.snapshot.notice).toBe(FULL_NOTICE);
    expect(w.toDoc().tabs).toHaveLength(MAX_TABS);
    w.close(first);
    expect(w.snapshot.notice).toBeNull();
    await w.open('m_1', 'alpha', A);
    expect(w.snapshot.tabs).toHaveLength(MAX_TABS);
    expect(ids(w)).toContain('trm_a');
  });
});
