// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppPage, ShareItem } from '@/api/types';
import type { DashboardConfig } from '@/lib/config';
import { L, apane, app, machine, pid, row, shareId, wid } from '@/test-layout';
import { keepPage, pageKey } from './app-pages';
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
const firstPage = (ws: Workspaces, n: number): AppPage => {
  const { path, hash } = (tabOf(ws, n)?.conn as unknown as { d: AppPage }).d;
  return hash === undefined ? { path } : { path, hash };
};
const says = (ws: Workspaces, n: number, page: AppPage) => (tabOf(ws, n)?.host as FrameHost).onAt?.(page);
const NONE = { path: undefined };

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
});

describe('an app pane after a refresh', () => {
  it('is on the page it was last on, each pane its own, a guest’s too, and the stored layout says nothing of it', async () => {
    const before = await load();
    expect([1, 2, 3].map((n) => firstPage(before, n))).toEqual([NONE, NONE, NONE]);
    says(before, 1, { path: '/one' });
    says(before, 1, { path: '/one?token=secret', hash: '#a' });
    says(before, 3, { path: '/three' });
    expect(JSON.stringify([before.toLayout(), before.toDoc()])).not.toMatch(/one|three|secret/);
    expect(JSON.stringify({ ...localStorage })).not.toMatch(/one|three|secret/);

    const after = await load();
    expect(firstPage(after, 1)).toEqual({ path: '/one?token=secret', hash: '#a' });
    expect(firstPage(after, 2)).toEqual(NONE);
    expect(firstPage(after, 3)).toEqual({ path: '/three' });
  });

  it('is on the start page where what is kept is no page of the app, or is another user’s', async () => {
    keepPage(sessionStorage, pageKey(USER, pid(1), app(1)), { path: 'https://evil.test/' });
    keepPage(sessionStorage, pageKey(USER, pid(3), app(2)), { path: '//evil.test/' });
    keepPage(sessionStorage, pageKey('u_2', pid(2), app(1)), { path: '/theirs' });
    const ws = await load();
    expect([1, 2, 3].map((n) => firstPage(ws, n))).toEqual([NONE, NONE, NONE]);
  });

  it('is on the start page once the pane was closed, and a frame of a page signed out keeps nothing', async () => {
    const ws = await load();
    for (const n of [1, 2, 3]) says(ws, n, { path: `/${n}` });
    ws.close(pid(1));
    expect(Object.keys(sessionStorage).sort()).toEqual(
      [pageKey(USER, pid(2), app(1)), pageKey(USER, pid(3), app(2))].sort(),
    );
    const { onAt } = tabOf(ws, 2)?.host as FrameHost;
    ws.closeAll();
    sessionStorage.clear();
    onAt?.({ path: '/late' });
    expect(Object.keys(sessionStorage)).toEqual([]);
  });
});
