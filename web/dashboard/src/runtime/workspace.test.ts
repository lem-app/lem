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

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppItem, ShareItem, TerminalItem } from '@/api/types';
import type { DashboardConfig } from '@/lib/config';
import { nextLayout, Workspaces, type Tab } from './workspace';

vi.mock('./connection', () => ({
  ResourceConnection: class {
    close = vi.fn();
    snapshot = { status: 'connecting' };
    subscribe = () => () => {};
    constructor(readonly d: unknown) {}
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
const APP: AppItem = {
  ref: { kind: 'app', id: 'app_1' },
  label: 'web',
  created_at: 0,
  updated_at: 0,
  upstream: { kind: 'loopback', port: 8080, family: 'v4' },
  published: true,
  reachability: 'reachable',
};

beforeEach(() => {
  localStorage.clear();
});

const conn = (t: Tab | undefined) => {
  if (t?.conn == null) throw new Error('no connection');
  return t.conn;
};

/** A workspace with three tabs, opened in this order: a, b, c. */
async function three() {
  const ws = new Workspaces(CFG, {} as never, {} as never, 'u_1', undefined, { panes: false });
  const a = await ws.open('m_1', 'alpha', term('trm_a'));
  const b = await ws.open('m_1', 'alpha', APP);
  const c = await ws.open('m_1', 'alpha', term('trm_c'));
  return { ws, a, b, c };
}

describe('Workspace tabs', () => {
  it('opens each resource once, in the focused pane', async () => {
    const { ws, a, b, c } = await three();
    expect(ws.snapshot.tabs.map((t) => t.id)).toEqual([a, b, c]);
    expect(ws.snapshot.panes).toEqual([c, null]);
    expect(await ws.open('m_1', 'alpha', APP)).toBe(b);
    expect(ws.snapshot.tabs).toHaveLength(3);
    expect(ws.snapshot.panes).toEqual([b, null]);
  });

  it("a terminal's connection gets its machine's engine version from the inventory (setEngines)", async () => {
    const ws = new Workspaces(CFG, {} as never, {} as never, 'u_1', undefined, { panes: false });
    const version = (id: string) => {
      const t = ws.snapshot.tabs.find((x) => x.id === id);
      return (conn(t) as unknown as { d: { engineVersion?: string } }).d.engineVersion;
    };
    expect(version(await ws.open('m_1', 'alpha', term('trm_a')))).toBeUndefined();
    ws.setEngines((m) => (m === 'm_1' ? 'lem-0.1.3' : undefined));
    expect(version(await ws.open('m_1', 'alpha', term('trm_b')))).toBe('lem-0.1.3');
    expect(version(await ws.open('m_2', 'beta', term('trm_c')))).toBeUndefined();
  });

  it('a second open while the first waits is the same tab', async () => {
    const ws = new Workspaces(CFG, {} as never, {} as never, 'u_1', undefined, { panes: false });
    const [x, y] = await Promise.all([ws.open('m_1', 'alpha', APP), ws.open('m_1', 'alpha', APP)]);
    expect(x).toBe(y);
    expect(ws.snapshot.tabs).toHaveLength(1);
  });

  it('closing a tab ends its connection and empties its pane', async () => {
    const { ws, b, c } = await three();
    const tab = ws.snapshot.tabs.find((t) => t.id === c);
    ws.close(c);
    expect(conn(tab).close).toHaveBeenCalledWith('user');
    expect(ws.snapshot.tabs.map((t) => t.id)).not.toContain(c);
    expect(ws.snapshot.panes).toEqual([null, null]);
    ws.show(b);
    expect(ws.snapshot.panes).toEqual([b, null]);
  });

  it('closeAll ends every connection, and later opens are refused', async () => {
    const { ws } = await three();
    const tabs = ws.snapshot.tabs;
    ws.closeAll();
    for (const t of tabs) expect(conn(t).close).toHaveBeenCalledWith('signout');
    expect(ws.snapshot.tabs).toEqual([]);
    expect(ws.signal.aborted).toBe(true);
    await expect(ws.open('m_1', 'alpha', term('trm_z'))).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('Workspace layout', () => {
  it('cycles single, split, stack, single', async () => {
    expect(nextLayout('single')).toBe('split');
    expect(nextLayout('split')).toBe('stack');
    expect(nextLayout('stack')).toBe('single');
    const { ws } = await three();
    expect(ws.snapshot.layout).toBe('single');
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      ws.cycleLayout();
      seen.push(ws.snapshot.layout);
    }
    expect(seen).toEqual(['split', 'stack', 'single']);
  });

  it('two panes: the first keeps its tab, the second starts empty, tabs open in the focused one', async () => {
    const { ws, a, b, c } = await three();
    ws.setLayout('split');
    expect(ws.snapshot.panes).toEqual([c, null]);
    expect(ws.snapshot.focus).toBe(0);
    ws.setFocus(1);
    ws.show(a);
    expect(ws.snapshot.panes).toEqual([c, a]);
    // A tab shown in the other pane moves: the panes swap.
    ws.show(c);
    expect(ws.snapshot.panes).toEqual([a, c]);
    ws.setFocus(0);
    ws.show(b);
    expect(ws.snapshot.panes).toEqual([b, c]);
  });

  it('split and stack keep the panes and the focus', async () => {
    const { ws, a, c } = await three();
    ws.setLayout('split');
    ws.setFocus(1);
    ws.show(a);
    ws.setLayout('stack');
    expect(ws.snapshot).toMatchObject({ layout: 'stack', panes: [c, a], focus: 1 });
    ws.setLayout('split');
    expect(ws.snapshot).toMatchObject({ layout: 'split', panes: [c, a], focus: 1 });
  });

  it("back to one pane keeps the focused pane's tab", async () => {
    const { ws, a, c } = await three();
    ws.setLayout('stack');
    ws.setFocus(1);
    ws.show(a);
    ws.setLayout('single');
    expect(ws.snapshot).toMatchObject({ layout: 'single', panes: [a, null], focus: 0 });

    ws.setLayout('split');
    ws.setFocus(1);
    ws.show(c);
    ws.setFocus(0);
    ws.setLayout('single');
    expect(ws.snapshot.panes).toEqual([a, null]);
  });

  it('back to one pane from an empty focused pane keeps the other tab', async () => {
    const { ws, c } = await three();
    ws.setLayout('split');
    ws.setFocus(1);
    ws.setLayout('single');
    expect(ws.snapshot.panes).toEqual([c, null]);
  });

  it('one pane has no second pane to focus', async () => {
    const { ws, a } = await three();
    ws.setFocus(1);
    expect(ws.snapshot.focus).toBe(0);
    ws.show(a);
    expect(ws.snapshot.panes).toEqual([a, null]);
  });

  it('full screen keeps its tab through a layout change', async () => {
    const { ws, a, c } = await three();
    ws.setLayout('split');
    ws.setFocus(1);
    ws.show(a);
    ws.maximize(c);
    ws.setLayout('single');
    expect(ws.snapshot).toMatchObject({ full: c, panes: [c, null] });
    ws.restore();
    expect(ws.snapshot.full).toBeNull();
    expect(ws.snapshot.layout).toBe('single');
  });

  it('closing the tab of a pane leaves the other pane as it is', async () => {
    const { ws, a, c } = await three();
    ws.setLayout('split');
    ws.setFocus(1);
    ws.show(a);
    ws.close(c);
    expect(ws.snapshot.panes).toEqual([null, a]);
    expect(ws.snapshot.focus).toBe(1);
  });
});

describe('Workspace: a terminal shared with the user', () => {
  const SHARE: ShareItem = {
    id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9VW',
    machine_id: 'm_owner',
    machine_alias: 'laptop',
    resource: 'trm_shared',
    resource_label: 'build',
    role: 'terminal.typist',
    state: 'active',
    lifetime: 3600,
    created_at: 0,
    invite_expires_at: 0,
    owner_id: 'u_owner',
    owner_name: 'Alice',
    owner_provider: 'Google',
  };
  const names = { label: 'build', machine: "Alice's laptop", owner: 'Alice' };

  it('opens once, connects through the share, without program copy', async () => {
    const ws = new Workspaces(CFG, {} as never, {} as never, 'u_1', undefined, { panes: false });
    const id = await ws.openShared(SHARE, names);
    expect(await ws.openShared(SHARE, names)).toBe(id);
    const t = ws.snapshot.tabs.find((x) => x.id === id);
    expect(t?.guest).toEqual({
      shareId: SHARE.id,
      role: 'terminal.typist',
      ownerName: 'Alice',
      ownerId: 'u_owner',
      ownerProvider: 'Google',
    });
    expect(t?.machineAlias).toBe("Alice's laptop");
    const d = (conn(t) as unknown as { d: Record<string, unknown> }).d;
    expect(d.guest).toEqual({ shareId: SHARE.id });
    expect(d.copy).toBeUndefined();
    expect(d.machineId).toBe('m_owner');
  });

  it('is never written to the stored workspace, and a stored one adopted keeps it', async () => {
    const ws = new Workspaces(CFG, {} as never, {} as never, 'u_1', undefined, { panes: false });
    const own = await ws.open('m_1', 'alpha', term('trm_a'));
    const g = await ws.openShared(SHARE, names);
    expect(ws.snapshot.panes[0]).toBe(g);
    const doc = ws.toDoc();
    expect(doc.tabs.map((t) => t.id)).toEqual([own]);
    expect(doc.panes).toEqual(['', '']);
    ws.adopt(doc);
    expect(ws.snapshot.tabs.map((t) => t.id)).toEqual([own, g]);
    expect(ws.snapshot.panes[0]).toBe(g);
  });

  it("the inventory leaves it alone: its names are the share's", async () => {
    const ws = new Workspaces(CFG, {} as never, {} as never, 'u_1', undefined, { panes: false });
    const g = await ws.openShared(SHARE, names);
    ws.reconcile({
      machines: { state: 'ok', value: [] },
      resources: {},
      machinesRead: Number.MAX_SAFE_INTEGER,
      read: {},
    });
    const t = ws.snapshot.tabs.find((x) => x.id === g);
    expect(t?.label).toBe('build');
    expect(t?.machineAlias).toBe("Alice's laptop");
  });
});
