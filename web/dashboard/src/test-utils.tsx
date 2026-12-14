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

import { Toasts } from '@/components/Toasts';
import { PresenceContext, type PresenceStore } from '@/lib/presence-store';
import { ToastContext, type ToastStore } from '@/lib/toasts';
import { render } from '@testing-library/react';
import { vi } from 'vitest';
import { useEffect, type ReactNode } from 'react';
import type { Api } from '@/api/client';
import type { AppItem, InventoryItem, MachineSummary, ResourceListResponse, TerminalItem } from '@/api/types';
import { LemContext, type Lem } from '@/app-context';
import { useDialogs, type DialogRequest } from '@/components/dialogs/controller';
import { DialogsProvider } from '@/components/dialogs/DialogHost';
import { InventoryContext, InventoryStore } from '@/lib/inventory';
import { NoticesStore } from '@/lib/notices';
import { SharingContext, type SharingStore } from '@/lib/share-store';
import { ProgramCopy } from '@/runtime/program-copy';
import { PaneHeader, type PaneActions } from '@/components/workspace/PaneHeader';
import type { BesideAction } from '@/components/workspace/Panes';
import type { Tab } from '@/runtime/workspace';

/**
 * Fake timers that waitFor and findBy step as well. Testing Library
 * advances a fake clock only when it sees Jest's (a global `jest` and a
 * faked setTimeout); otherwise it polls on the faked setInterval, which
 * never fires, and its own timeout never comes. Lending it a `jest` that
 * steps vitest's clock makes a wait cost no real time and still fail at its
 * timeout. Undo with vi.useRealTimers() and vi.unstubAllGlobals().
 */
export function fakeClock(
  toFake: NonNullable<Parameters<typeof vi.useFakeTimers>[0]>['toFake'] = [
    'setTimeout',
    'clearTimeout',
    'setInterval',
    'clearInterval',
  ],
): void {
  vi.useFakeTimers({ toFake });
  vi.stubGlobal('jest', { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) });
}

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
    show: vi.fn(),
    dropKeys: vi.fn(),
    signal: new AbortController().signal,
    copy: new ProgramCopy(null, 'u_1'),
  };
}

/**
 * Renders `ui` signed in: Lem (api, workspace, the rest faked), the shared
 * inventory read from `api`, and the dialog controller.
 */
export function renderSignedIn(
  ui: ReactNode,
  {
    api,
    lem = {},
    sharing,
    presence,
    toasts,
  }: {
    api: Partial<Api>;
    lem?: Partial<Lem>;
    sharing?: SharingStore;
    presence?: PresenceStore;
    toasts?: ToastStore;
  },
) {
  const workspace = fakeWorkspace();
  const value = {
    cfg: { installCommand: null, cpOrigin: 'https://app.lem.test' },
    api,
    signaling: {},
    workspace,
    session: { user: { id: 'u_1', issuer: 'https://id.example', name: 'Ada' }, notices: [] },
    signOut: () => {},
    signOutTo: () => {},
    machineNotices: new NoticesStore(api as Api, { notices: [], more: false }),
    ...lem,
  } as unknown as Lem;
  const store = new InventoryStore(api as Api);
  void store.reload();
  const r = render(
    <LemContext.Provider value={value}>
      <InventoryContext.Provider value={store}>
        <SharingContext.Provider value={sharing ?? null}>
          <PresenceContext.Provider value={presence ?? null}>
            <ToastContext.Provider value={toasts ?? null}>
              <DialogsProvider>
                {ui}
                {toasts !== undefined && <Toasts />}
              </DialogsProvider>
            </ToastContext.Provider>
          </PresenceContext.Provider>
        </SharingContext.Provider>
      </InventoryContext.Provider>
    </LemContext.Provider>,
  );
  return { ...r, store, workspace, lem: value };
}

export function terminal(id: string, label: string, over: Partial<TerminalItem> = {}): TerminalItem {
  return {
    ref: { kind: 'terminal', id },
    label,
    created_at: 0,
    updated_at: 0,
    state: 'running',
    attached: 0,
    ...over,
  };
}

export function app(id: string, label: string, port: number, over: Partial<AppItem> = {}): AppItem {
  return {
    ref: { kind: 'app', id },
    label,
    created_at: 0,
    updated_at: 0,
    upstream: { kind: 'loopback', port, family: 'v4' },
    published: true,
    reachability: 'reachable',
    ...over,
  };
}

/** Opens `request` once mounted (in renderSignedIn's dialog controller). */
export function OpenDialog({ request }: { request: DialogRequest }) {
  const { open } = useDialogs();
  useEffect(() => open(request), [open, request]);
  return null;
}

/** The Workspaces view's pane header for `tab`, wide, with the actions the
 * tiling gives a pane of a split (Tiling.tsx), as it gives them: `beside`
 * is the another-one-beside it would give (none for a guest's pane). */
export function TestPaneHeader({ tab, beside = null }: { tab: Tab; beside?: BesideAction | null }) {
  const a: PaneActions = {
    canSplit: () => true,
    split: () => {},
    zoomed: false,
    zoom: () => {},
    close: () => {},
    even: null,
    nudge: {},
    moveTo: [],
    moveNew: () => {},
    full: () => {},
    beside,
  };
  return (
    <PaneHeader
      tab={tab}
      a={a}
      style={{}}
      compact={false}
      narrow={false}
      keyed={false}
      tone="plain"
      tried={false}
      shown
      width={900}
      onPress={() => {}}
      onEnter={() => {}}
      onHeight={() => {}}
      exitFocus={null}
    />
  );
}
