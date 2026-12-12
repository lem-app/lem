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

// A tab open in its own tab (ADR-0014 §13): the pane keeps its place, its
// order and its stored entry, and holds no frame and no connection until
// Use here; this browser keeps that across a reload, so a reload does not
// connect a second copy.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineSummary, ResourceListResponse, TerminalItem } from '@/api/types';
import type { Loaded } from '@/app-context';
import type { DashboardConfig } from '@/lib/config';
import { stamp } from '@/lib/stamp';
import { elsewhereKey, forgetWorkspaces } from './persist';
import { Workspaces, type InventoryState } from './workspace';

// Every connection made, by the resource it is for, and each one closed.
const { made, closed } = vi.hoisted(() => ({ made: [] as string[], closed: [] as string[] }));
vi.mock('./connection', () => ({
  ResourceConnection: class {
    private readonly id: string;
    constructor(d: { resource: { ref: { id: string } } }) {
      this.id = d.resource.ref.id;
      made.push(this.id);
    }
    close = () => {
      closed.push(this.id);
    };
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

const term = (id: string): TerminalItem => ({
  ref: { kind: 'terminal', id },
  label: id,
  created_at: 0,
  updated_at: 0,
  state: 'running',
  attached: 0,
});
const A = term('trm_a');
const B = term('trm_b');
const ALPHA: MachineSummary = {
  machine_id: 'm_1',
  alias: 'alpha',
  status: 'active',
  online: true,
  key_version: 1,
};
const list = (items: TerminalItem[]): Loaded<ResourceListResponse> => ({
  state: 'ok',
  value: { machine_id: 'm_1', state_id: 's', seq: 1, resources: items, unknown: [] },
});
const inv = (items: TerminalItem[]): InventoryState => ({
  machines: { state: 'ok', value: [ALPHA] },
  resources: { m_1: list(items) },
  machinesRead: stamp(),
  read: { m_1: stamp() },
});
const page = () => new Workspaces(CFG, {} as never, {} as never, 'u_1', localStorage, { panes: false });
const flush = () => new Promise((r) => setTimeout(r, 0));

/** a and b, split: a left, b right; shown. */
async function two() {
  const ws = page();
  const a = await ws.open('m_1', 'alpha', A);
  ws.setLayout('split');
  ws.setFocus(1);
  const b = await ws.open('m_1', 'alpha', B);
  ws.setShown(true);
  made.length = 0;
  return { ws, a, b };
}

beforeEach(() => {
  localStorage.clear();
  made.length = 0;
  closed.length = 0;
});

describe('A pane open in its own tab', () => {
  it('lets go of its frame and connection, and keeps its place, its order and its stored entry', async () => {
    const { ws, a, b } = await two();
    const doc = ws.toDoc();
    ws.elsewhere(a);
    const t = ws.snapshot.tabs.find((x) => x.id === a);
    expect(closed).toEqual(['trm_a']);
    expect(t).toMatchObject({ elsewhere: true, conn: null, host: null, idle: 'ready' });
    expect(ws.snapshot.tabs.map((x) => x.id)).toEqual([a, b]);
    expect(ws.snapshot.panes).toEqual([a, b]);
    expect(ws.toDoc()).toEqual(doc);
    expect(localStorage.getItem(elsewhereKey('u_1', a))).toBe('1');
    // Shown, it connects nothing.
    ws.show(a);
    await flush();
    expect(made).toEqual([]);
    // Once only.
    ws.elsewhere(a);
    expect(closed).toEqual(['trm_a']);
  });

  it('Use here connects it in its pane again, and this browser forgets the mark', async () => {
    const { ws, a } = await two();
    ws.elsewhere(a);
    ws.useHere(a);
    await flush();
    expect(made).toEqual(['trm_a']);
    const t = ws.snapshot.tabs.find((x) => x.id === a);
    expect(t?.elsewhere).toBeUndefined();
    expect(t?.idle).toBeNull();
    expect(localStorage.getItem(elsewhereKey('u_1', a))).toBeNull();
  });

  it('Use here asks the keys for its frame once drawn, as a tab shown does; the user going to a field drops that (ADR-0015 §6)', async () => {
    const { ws, a } = await two();
    ws.elsewhere(a);
    ws.gaveKeys();
    expect(ws.wantsKeys()).toBeNull();
    ws.useHere(a);
    expect(ws.wantsKeys()).toBe(a);
    ws.dropKeys();
    expect(ws.wantsKeys()).toBeNull();
  });

  it('a reload keeps it so: adopted from the document, shown and confirmed, it does not connect; the other does', async () => {
    const { ws, a } = await two();
    ws.elsewhere(a);
    const again = page();
    again.adopt(ws.toDoc());
    again.reconcile(inv([A, B]));
    again.setShown(true);
    made.length = 0;
    await flush();
    expect(made).toEqual(['trm_b']);
    expect(again.snapshot.tabs.find((x) => x.id === a)).toMatchObject({
      elsewhere: true,
      idle: 'ready',
      conn: null,
    });
    again.useHere(a);
    await flush();
    expect(made).toEqual(['trm_b', 'trm_a']);
  });

  it('its X closes it and forgets the mark; a tab gone from the document (closed elsewhere) takes its mark with it', async () => {
    const { ws, a, b } = await two();
    ws.elsewhere(a);
    ws.elsewhere(b);
    ws.close(a);
    expect(ws.snapshot.tabs.map((x) => x.id)).toEqual([b]);
    expect(localStorage.getItem(elsewhereKey('u_1', a))).toBeNull();
    expect(localStorage.getItem(elsewhereKey('u_1', b))).toBe('1');
    const other = page();
    other.adopt({ v: 1, tabs: [], layout: 'single', panes: ['', ''], focus: 0 });
    expect(localStorage.getItem(elsewhereKey('u_1', b))).toBeNull();
  });

  it('a pane being framed as its tab opens elsewhere is never mounted', async () => {
    const before = page();
    const id = await before.open('m_1', 'alpha', A);
    const ws = page();
    ws.adopt(before.toDoc());
    ws.reconcile(inv([A]));
    made.length = 0;
    closed.length = 0;
    ws.setShown(true);
    // The activation is under way (its label, its lock): it lets go now.
    ws.elsewhere(id);
    await flush();
    await flush();
    expect(ws.snapshot.tabs[0]).toMatchObject({ elsewhere: true, conn: null });
    expect(made).toEqual(['trm_a']);
    expect(closed).toEqual(['trm_a']);
  });

  it('kept per user: a sign-in keeps its own marks, a sign-out removes them', async () => {
    const { ws, a } = await two();
    ws.elsewhere(a);
    localStorage.setItem(elsewhereKey('u_2', 'tab_y'), '1');
    forgetWorkspaces(localStorage, 'u_1');
    expect(localStorage.getItem(elsewhereKey('u_1', a))).toBe('1');
    expect(localStorage.getItem(elsewhereKey('u_2', 'tab_y'))).toBeNull();
    forgetWorkspaces(localStorage);
    expect(localStorage.getItem(elsewhereKey('u_1', a))).toBeNull();
  });
});

/** What another page of this browser writing key does here. */
const fromAnotherPage = (key: string, newValue: string | null, storageArea: Storage = localStorage) =>
  window.dispatchEvent(new StorageEvent('storage', { key, newValue, storageArea }));

describe('Another Workspace page of the same user', () => {
  it("puts the tab in its own tab: this page's pane lets go too, keeping its place", async () => {
    const { ws, a, b } = await two();
    // The other page's own write; this page only hears it.
    localStorage.setItem(elsewhereKey('u_1', a), '1');
    fromAnotherPage(elsewhereKey('u_1', a), '1');
    expect(closed).toEqual(['trm_a']);
    expect(ws.snapshot.tabs.find((x) => x.id === a)).toMatchObject({ elsewhere: true, conn: null });
    expect(ws.snapshot.panes).toEqual([a, b]);
    await flush();
    expect(made).toEqual([]);
  });

  it('uses it there (Use here): this page stays a placeholder and connects nothing', async () => {
    const { ws, a } = await two();
    ws.elsewhere(a);
    localStorage.removeItem(elsewhereKey('u_1', a));
    fromAnotherPage(elsewhereKey('u_1', a), null);
    await flush();
    expect(made).toEqual([]);
    expect(ws.snapshot.tabs.find((x) => x.id === a)).toMatchObject({ elsewhere: true, conn: null });
  });

  it("is heard only from this browser's localStorage, for this user, until the sign-out", async () => {
    const { ws, a } = await two();
    fromAnotherPage(elsewhereKey('u_1', a), '1', sessionStorage);
    fromAnotherPage(elsewhereKey('u_2', a), '1');
    fromAnotherPage(`lem.workspace.elsewhere.v1.u_10.${a}`, '1');
    fromAnotherPage(elsewhereKey('u_1', a), '0');
    expect(closed).toEqual([]);
    ws.closeAll();
    closed.length = 0;
    const other = await two();
    other.ws.closeAll();
    closed.length = 0;
    fromAnotherPage(elsewhereKey('u_1', other.a), '1');
    expect(closed).toEqual([]);
  });
});
