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

// GuestOriginTidy as the app shell mounts it (ADR-0013 §7.1): the session
// user's label, the deployment's origin suffix and port, the list read
// again, and only where apps are shared.

import { act, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '@/api/client';
import type { Lem } from '@/app-context';
import { PresenceStore } from '@/lib/presence-store';
import { SharingStore } from '@/lib/share-store';
import { readOrigins, recordOrigin } from '@/session/origins';
import { pendingClears } from '@/session/signout';
import { renderSignedIn } from '@/test-utils';
import { share } from '@/test-sharing';
import { GuestOriginTidy } from './SharedPage';

const core = vi.hoisted(() =>
  vi.fn(async (ids: { userId: string }) => (ids.userId === 'u_1' ? 'g' : 'o').repeat(20)),
);
vi.mock('@lem/runtime/lem-label.js', () => ({
  originCore: core,
  resourceOrigin: async () => 'https://unused.u.lem.test',
}));
const clear = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@/session/signout', async (orig) => ({
  ...(await orig<typeof import('@/session/signout')>()),
  clearOriginInFrame: clear,
}));

const APP = 'app_01JDX5Q0Z8K3M4N5P6R7S8T9VX';
// The guest (the session user, u_1) had the owner's app open: its origin is recorded.
const MINE = { user_id: 'u_1', core: 'g'.repeat(20) };
const ended = share({
  resource: APP,
  resource_label: 'grafana',
  role: 'app.user',
  state: 'revoked',
  machine_id: 'm_owner',
  owner_id: 'u_owner',
  grantee_id: 'u_1',
});

async function mount(apps: boolean, list = [ended]) {
  const shared = vi.fn(async () => ({ shares: list, invitations_total: 0 }));
  const api = {
    machines: async () => ({ machines: [] }),
    shares: async () => ({ shares: [] }),
    shared,
  } as unknown as Api;
  const sharing = new SharingStore(api, { on: true, apps });
  await sharing.refresh('shared');
  renderSignedIn(<GuestOriginTidy />, {
    api,
    sharing,
    presence: new PresenceStore(api, 'u_1'),
    lem: {
      cfg: { cpOrigin: 'https://app.lem.test', originSuffix: 'u.lem.test', originPort: '8443' },
    } as unknown as Partial<Lem>,
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  return { shared };
}

beforeEach(() => {
  localStorage.clear();
  recordOrigin(localStorage, MINE);
  core.mockClear();
  clear.mockClear();
});
afterEach(cleanup);

describe('GuestOriginTidy, as wired in the app shell', () => {
  it("an ended app share: its origin, by the session user's label, is cleared with the deployment's suffix and port", async () => {
    const { shared } = await mount(true);
    await vi.waitFor(() => expect(clear).toHaveBeenCalledWith(MINE, 'u.lem.test', '8443'));
    expect(core).toHaveBeenCalledWith({
      cpOrigin: 'https://app.lem.test',
      userId: 'u_1',
      machineId: 'm_owner',
      resourceId: APP,
    });
    // Never by the owner's ID.
    expect(core).not.toHaveBeenCalledWith(expect.objectContaining({ userId: 'u_owner' }));
    // Read again from the control plane before anything moved.
    expect(shared.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(readOrigins(localStorage)).toEqual([]);
    expect(pendingClears(localStorage)).toEqual([]);
  });

  it('where apps are not shared: nothing', async () => {
    await mount(false);
    expect(core).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(readOrigins(localStorage)).toEqual([MINE]);
  });

  it('the share still active: nothing', async () => {
    await mount(true, [{ ...ended, state: 'active' }]);
    expect(clear).not.toHaveBeenCalled();
    expect(readOrigins(localStorage)).toEqual([MINE]);
  });
});
