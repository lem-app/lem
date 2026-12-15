// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShareItem } from '@/api/types';
import type { Loaded } from '@/app-context';
import type { DashboardConfig } from '@/lib/config';
import { L, apane, app, machine, pid, row, shareId, terminal, tpane, wid } from '@/test-layout';
import type { Layout } from './layout/model';
import { Workspaces } from './workspace';

const { made } = vi.hoisted(() => ({ made: [] as string[] }));
vi.mock('./connection', () => ({
  ResourceConnection: class {
    close = vi.fn();
    snapshot = { status: 'connecting' };
    subscribe = () => () => {};
    constructor(d: { resource: { ref: { id: string } } }) {
      made.push(d.resource.ref.id);
    }
  },
}));
vi.mock('@lem/runtime/lem-label.js', () => ({
  resourceOrigin: async () => 'https://rexample.u.lem.test',
  originCore: async () => 'example',
}));

const CFG = { cpOrigin: 'https://app.lem.test', originSuffix: 'u.lem.test', originPort: '', build: 'b' };

const load = (afterCrash: boolean) =>
  new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', null, {
    panes: true,
    afterCrash,
  });

const share = (over: Partial<ShareItem>): ShareItem => ({
  id: shareId(1),
  machine_id: machine(1),
  machine_alias: 'nas',
  resource: app(1),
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
// Someone else's app and someone else's terminal, side by side in the workspace shown.
const SHARES: Loaded<ShareItem[]> = {
  state: 'ok',
  value: [
    share({}),
    share({
      id: shareId(2),
      resource: terminal(2),
      resource_label: 'build',
      upstream: undefined,
      role: 'terminal.viewer',
    }),
  ],
};
const BOTH: Layout = {
  workspaces: [{ id: wid(0), root: row(L(1), L(2)) }],
  panes: [apane(1, 1, 1, { share_id: shareId(1) }), tpane(2, 1, { share_id: shareId(2) })],
};
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};
const tabOf = (ws: Workspaces, id: string) => {
  const t = ws.snapshot.tabs.find((x) => x.id === id);
  if (t === undefined) throw new Error(`no tab ${id}`);
  return t;
};

async function shown(afterCrash: boolean) {
  const ws = load(afterCrash);
  ws.adoptLayout(BOTH);
  ws.reconcileShares(SHARES);
  ws.setShown(true);
  await flush();
  return ws;
}

beforeEach(() => {
  localStorage.clear();
  made.length = 0;
});

describe('A load after the dashboard stopped unexpectedly', () => {
  it('an ordinary load starts every pane shown, shared apps too', async () => {
    const ws = await shown(false);
    expect([...made].sort()).toEqual([app(1), terminal(2)].sort());
    expect(ws.heldAfterCrash(tabOf(ws, pid(1)))).toBe(false);
  });

  it('an app someone else shares is not started: no frame, no connection, until the user resumes that pane', async () => {
    const ws = await shown(true);
    expect(made, 'the shared app was started on the load after a crash').toEqual([terminal(2)]);
    const held = tabOf(ws, pid(1));
    expect(held).toMatchObject({ idle: 'ready', conn: null, host: null });
    expect(ws.heldAfterCrash(held)).toBe(true);
    expect(ws.heldAfterCrash(tabOf(ws, pid(2)))).toBe(false);
    // Nothing the workspace does by itself starts it: shown again, the list read again.
    ws.setShown(false);
    ws.setShown(true);
    ws.show(pid(1));
    ws.reconcileShares({ state: 'ok', value: [...SHARES.value] });
    await flush();
    expect(made).toEqual([terminal(2)]);
    ws.resume(pid(1));
    await flush();
    expect(made).toEqual([terminal(2), app(1)]);
    expect(tabOf(ws, pid(1)).idle).toBeNull();
    expect(ws.heldAfterCrash(tabOf(ws, pid(1)))).toBe(false);
  });

  it('resuming one held pane starts no other', async () => {
    const ws = load(true);
    ws.adoptLayout({
      workspaces: [{ id: wid(0), root: row(L(1), L(3)) }],
      panes: [apane(1, 1, 1, { share_id: shareId(1) }), apane(3, 3, 1, { share_id: shareId(3) })],
    });
    ws.reconcileShares({
      state: 'ok',
      value: [share({}), share({ id: shareId(3), resource: app(3) })],
    });
    ws.setShown(true);
    await flush();
    expect(made).toEqual([]);
    ws.resume(pid(3));
    await flush();
    expect(made).toEqual([app(3)]);
    expect(ws.heldAfterCrash(tabOf(ws, pid(1)))).toBe(true);
  });
  it('only what this load found is held: a shared app that comes with a later layout starts by itself', async () => {
    const ws = load(true);
    ws.adoptLayout({
      workspaces: [{ id: wid(0), root: row(L(1)) }],
      panes: [apane(1, 1, 1, { share_id: shareId(1) })],
    });
    const both = { state: 'ok' as const, value: [share({}), share({ id: shareId(3), resource: app(3) })] };
    ws.reconcileShares(both);
    ws.setShown(true);
    await flush();
    expect(made).toEqual([]);
    // Another device adds a pane, and the layout arrives here.
    ws.adoptLayout({
      workspaces: [{ id: wid(0), root: row(L(1), L(3)) }],
      panes: [apane(1, 1, 1, { share_id: shareId(1) }), apane(3, 3, 1, { share_id: shareId(3) })],
    });
    ws.reconcileShares(both);
    await flush();
    expect(made, 'a shared app that the stopped load never had was held').toEqual([app(3)]);
    expect(ws.heldAfterCrash(tabOf(ws, pid(3)))).toBe(false);
    expect(ws.heldAfterCrash(tabOf(ws, pid(1)))).toBe(true);
  });
});
