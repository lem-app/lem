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

// An app shared with the user, opened in the Workspace (ADR-0013 §7.1):
// its frame is on the guest's own label, recorded for sign-out to clear.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShareItem } from '@/api/types';
import type { DashboardConfig } from '@/lib/config';
import { ORIGINS_KEY, readOrigins } from '@/session/origins';
import { Workspaces, type Tab } from './workspace';

vi.mock('./connection', () => ({
  ResourceConnection: class {
    close = vi.fn();
    snapshot = { status: 'connecting' };
    subscribe = () => () => {};
    constructor(readonly d: unknown) {}
  },
}));

type Ids = { cpOrigin: string; userId: string; machineId: string; resourceId: string };
// A label per user: the guest's and the owner's differ, as the real ones do.
const seen = vi.hoisted(() => ({ origin: [] as unknown[], core: [] as unknown[] }));
vi.mock('@lem/runtime/lem-label.js', () => ({
  resourceOrigin: async (ids: Ids) => {
    seen.origin.push(ids);
    return `https://a${ids.userId === 'u_guest' ? 'g'.repeat(20) : 'o'.repeat(20)}.u.lem.test`;
  },
  originCore: async (ids: Ids) => {
    seen.core.push(ids);
    return ids.userId === 'u_guest' ? 'g'.repeat(20) : 'o'.repeat(20);
  },
}));

const CFG = {
  cpOrigin: 'https://app.lem.test',
  originSuffix: 'u.lem.test',
  originPort: '',
  build: 'b',
} as unknown as DashboardConfig;

const SHARE: ShareItem = {
  id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9AP',
  machine_id: 'm_owner',
  machine_alias: 'nas',
  resource: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9VX',
  resource_label: 'grafana',
  upstream: { port: 3000, family: 'v4' },
  role: 'app.user',
  state: 'active',
  lifetime: 604800,
  created_at: 0,
  invite_expires_at: 0,
  owner_id: 'u_owner',
  owner_name: 'Alice',
  owner_provider: 'Google',
  grantee_id: 'u_guest',
};
const names = { label: 'grafana', machine: "Alice's nas", owner: 'Alice' };

const depsOf = (t: Tab | undefined) => (t?.conn as unknown as { d: Record<string, unknown> }).d;

beforeEach(() => {
  localStorage.clear();
  seen.origin.length = 0;
  seen.core.length = 0;
});

describe('Workspace: an app shared with the user', () => {
  it("[secure] its frame is on the guest's own label, never the owner's, and recorded for sign-out", async () => {
    const ws = new Workspaces(CFG, {} as never, {} as never, 'u_guest', undefined, { panes: false });
    const id = await ws.openShared(SHARE, names);
    const t = ws.snapshot.tabs.find((x) => x.id === id);
    // ADR-0013 §7.1: core over (cp_origin, the guest's user ID, machine, app).
    const want = {
      cpOrigin: 'https://app.lem.test',
      userId: 'u_guest',
      machineId: 'm_owner',
      resourceId: SHARE.resource,
    };
    expect(seen.origin).toEqual([want]);
    expect(seen.core).toEqual([want]);
    expect(seen.origin).not.toContainEqual(expect.objectContaining({ userId: 'u_owner' }));
    // The frame's init names the guest (the frame checks its own origin by it).
    const d = depsOf(t);
    expect(d.userId).toBe('u_guest');
    expect(d.machineId).toBe('m_owner');
    expect(d.guest).toEqual({ shareId: SHARE.id });
    // ADR-0003 §9.4: sign-out clears what this profile framed.
    expect(readOrigins(localStorage)).toEqual([{ user_id: 'u_guest', core: 'g'.repeat(20) }]);
    expect(localStorage.getItem(ORIGINS_KEY)).not.toContain('u_owner');
    // The app as the share names it: its port, no inventory of the owner's.
    expect(d.resource).toMatchObject({
      ref: { kind: 'app', id: SHARE.resource },
      label: 'grafana',
      upstream: { kind: 'loopback', port: 3000, family: 'v4' },
    });
    expect(t?.guest).toMatchObject({ shareId: SHARE.id, role: 'app.user', ownerId: 'u_owner' });
    expect(t?.ref).toEqual({ kind: 'app', id: SHARE.resource });
  });

  it('[secure] nothing opens without its port, or with a role that does not fit the resource', async () => {
    const ws = new Workspaces(CFG, {} as never, {} as never, 'u_guest', undefined, { panes: false });
    await expect(ws.openShared({ ...SHARE, upstream: undefined }, names)).rejects.toThrow();
    await expect(
      ws.openShared({ ...SHARE, resource: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW' }, names),
    ).rejects.toThrow();
    await expect(
      ws.openShared({ ...SHARE, role: 'terminal.viewer', resource: SHARE.resource }, names),
    ).rejects.toThrow();
    expect(ws.snapshot.tabs).toHaveLength(0);
    expect(seen.origin).toHaveLength(0);
    expect(readOrigins(localStorage)).toEqual([]);
  });

  it('is never written to the stored workspace', async () => {
    const ws = new Workspaces(CFG, {} as never, {} as never, 'u_guest', undefined, { panes: false });
    await ws.openShared(SHARE, names);
    expect(ws.toDoc().tabs).toEqual([]);
  });
});
