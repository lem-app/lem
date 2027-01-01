// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppPage, ShareItem } from '@/api/types';
import type { DashboardConfig } from '@/lib/config';
import { L, apane, app, machine, pid, row, shareId, wid } from '@/test-layout';
import { pageKeyAt } from './app-pages';
import type { FrameHost } from './frame-host';
import type { Layout } from './layout/model';
import { Workspaces, type InventoryState } from './workspace';

vi.mock('./connection', () => ({
  ResourceConnection: class {
    close = vi.fn();
    snapshot = { status: 'connecting' };
    subscribe = () => () => {};
    constructor(readonly d: unknown) {}
  },
}));
vi.mock('@lem/runtime/lem-label.js', () => ({
  resourceOrigin: async () => 'https://aexample.u.lem.test',
  originCore: async () => 'example',
}));

const CFG = {
  cpOrigin: 'https://app.lem.test',
  originSuffix: 'u.lem.test',
  originPort: '',
  build: 'b',
} as unknown as DashboardConfig;
const USER = 'u_1';

const INVENTORY = {
  machines: {
    state: 'ok',
    value: [{ machine_id: machine(1), alias: 'nas', status: 'active', online: true }],
  },
  resources: {
    [machine(1)]: {
      state: 'ok',
      value: {
        resources: [
          {
            ref: { kind: 'app', id: app(1) },
            label: 'grafana',
            state: 'running',
            upstream: { kind: 'loopback', port: 3000, family: 'v4' },
          },
        ],
      },
    },
  },
} as unknown as InventoryState;

const SHARE = {
  id: shareId(1),
  machine_id: machine(1),
  machine_alias: 'nas',
  resource: app(2),
  resource_label: 'wiki',
  upstream: { port: 3000, family: 'v4' },
  role: 'app.user',
  state: 'active',
  owner_id: 'u_2',
  owner_name: 'Owner',
} as ShareItem;

// Two panes of the user's own app, and one of an app someone shares with them.
const LAYOUT: Layout = {
  workspaces: [{ id: wid(0), root: row(L(1), L(2), L(3)) }],
  panes: [apane(1, 1), apane(2, 1), apane(3, 2, 1, { share_id: shareId(1) })],
};

async function load(): Promise<Workspaces> {
  const ws = new Workspaces(CFG, {} as never, {} as never, USER, null, { panes: true });
  ws.setShown(true);
  ws.adoptLayout(LAYOUT);
  ws.reconcile({ ...INVENTORY });
  ws.reconcileShares({ state: 'ok', value: [SHARE] });
  await vi.waitFor(() => expect(ws.snapshot.tabs.map((t) => t.idle)).toEqual([null, null, null]));
  return ws;
}
const tabOf = (ws: Workspaces, n: number) => ws.snapshot.tabs.find((t) => t.id === pid(n));
const depsOf = (ws: Workspaces, id: string) =>
  (ws.snapshot.tabs.find((t) => t.id === id)?.conn as unknown as { d: AppPage & { pageKey?: string } }).d;
const keys = (ws: Workspaces) => [1, 2, 3].map((n) => depsOf(ws, pid(n)).pageKey);
const stored = () => Object.keys(sessionStorage).sort();
const at = (pane: number, ref: number) => pageKeyAt(USER, pid(pane), app(ref));

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
});

describe('the key an app pane’s page is kept under', () => {
  it('is the pane’s own, a guest’s too, the same after a refresh, and never in the stored layout', async () => {
    const before = await load();
    const made = keys(before);
    expect(new Set(made).size).toBe(3);
    for (const k of made) {
      expect(k).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(JSON.stringify([before.toLayout(), before.toDoc(), { ...localStorage }])).not.toContain(k);
    }
    expect(keys(await load())).toEqual(made);
  });

  it('the dashboard takes no word of the page from the frame', async () => {
    const ws = await load();
    for (const n of [1, 2, 3]) expect((tabOf(ws, n)?.host as FrameHost).onAt).toBeNull();
  });

  it('a page the user chose goes along with it, for the frame to put first', async () => {
    const ws = await load();
    const item = tabOf(ws, 1)?.item;
    if (item == null) throw new Error('no item');
    const id = await ws.beside(pid(1), machine(1), 'nas', item, { path: '/chosen', hash: '#a' });
    expect(depsOf(ws, id)).toMatchObject({ path: '/chosen', hash: '#a' });
    expect(depsOf(ws, id).pageKey).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(keys(ws)).not.toContain(depsOf(ws, id).pageKey);
  });

  it('is forgotten as the pane closes, and as a layout without it is adopted', async () => {
    const ws = await load();
    expect(stored()).toEqual([at(1, 1), at(2, 1), at(3, 2)].sort());
    ws.close(pid(1));
    expect(stored()).toEqual([at(2, 1), at(3, 2)].sort());
    ws.adoptLayout({ workspaces: [{ id: wid(0), root: L(3) }], panes: LAYOUT.panes.slice(2) });
    expect(stored()).toEqual([at(3, 2)]);
  });

  it('is forgotten as the pane closes without the panes mode', async () => {
    const ws = new Workspaces(CFG, {} as never, {} as never, USER, null, { panes: false });
    const id = await ws.openShared(SHARE, { label: 'wiki', machine: 'nas', owner: 'Owner' });
    expect(stored()).toEqual([pageKeyAt(USER, id, app(2))]);
    ws.close(id);
    expect(stored()).toEqual([]);
  });
});
