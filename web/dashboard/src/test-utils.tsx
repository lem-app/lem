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

/** Test helpers: the signed-in providers around a component, with fakes. */

import { render } from '@testing-library/react';
import { vi } from 'vitest';
import type { ReactNode } from 'react';
import type { Api } from '@/api/client';
import type { InventoryItem, MachineSummary, ResourceListResponse } from '@/api/types';
import { LemContext, type Lem } from '@/app-context';
import { DialogsProvider } from '@/components/dialogs/DialogHost';
import { InventoryContext, InventoryStore } from '@/lib/inventory';
import { NoticesStore } from '@/lib/notices';

export function machine(id: string, alias: string, over: Partial<MachineSummary> = {}): MachineSummary {
  return { machine_id: id, alias, status: 'active', online: true, key_version: 1, ...over };
}

export function list(machineId: string, resources: InventoryItem[]): ResourceListResponse {
  return { machine_id: machineId, state_id: 's_1', seq: 1, resources, unknown: [] };
}

/** A workspace that records what is opened. */
export function fakeWorkspace() {
  return {
    subscribe: () => () => {},
    snapshot: { waiting: 0, tabs: [], full: null },
    open: vi.fn(async () => 'tab-1'),
    signal: new AbortController().signal,
  };
}

/**
 * Renders `ui` signed in: Lem (api, workspace, the rest faked), the shared
 * inventory read from `api`, and the dialog controller.
 */
export function renderSignedIn(ui: ReactNode, { api, lem = {} }: { api: Partial<Api>; lem?: Partial<Lem> }) {
  const workspace = fakeWorkspace();
  const value = {
    cfg: { installCommand: null },
    api,
    signaling: {},
    workspace,
    session: { user: { id: 'u_1', issuer: 'https://id.example', name: 'Ada' }, notices: [] },
    signOut: () => {},
    machineNotices: new NoticesStore(api as Api, { notices: [], more: false }),
    ...lem,
  } as unknown as Lem;
  const store = new InventoryStore(api as Api);
  void store.reload();
  const r = render(
    <LemContext.Provider value={value}>
      <InventoryContext.Provider value={store}>
        <DialogsProvider>{ui}</DialogsProvider>
      </InventoryContext.Provider>
    </LemContext.Provider>,
  );
  return { ...r, store, workspace, lem: value };
}
