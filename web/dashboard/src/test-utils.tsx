// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Toasts } from '@/components/Toasts';
import { PresenceContext, type PresenceStore } from '@/lib/presence-store';
import { ToastContext, type ToastStore } from '@/lib/toasts';
import { render } from '@testing-library/react';
import { expect, vi } from 'vitest';
import { useEffect, type ComponentProps, type ReactNode } from 'react';
import { Actions } from '@/api/operations';
import type { Api } from '@/api/client';
import type { AppItem, InventoryItem, MachineSummary, ResourceListResponse, TerminalItem } from '@/api/types';
import { LemContext, type Lem } from '@/app-context';
import { useDialogs, type DialogRequest } from '@/components/dialogs/controller';
import { DialogsProvider } from '@/components/dialogs/DialogHost';
import { InventoryContext, InventoryStore } from '@/lib/inventory';
import { NoticesStore } from '@/lib/notices';
import { SharingContext, type SharingStore } from '@/lib/share-store';
import { takeTrip } from '@/session/step-up';
import { fakeLock } from '@/test-lock';
import { OpenRate } from '@/runtime/open-ask';
import { ProgramCopy } from '@/runtime/program-copy';
import { SessionsContext, type SessionsSource } from '@/runtime/sessions';
import { PaneHeader, type PaneActions } from '@/components/workspace/PaneHeader';
import type { BesideAction } from '@/components/workspace/Panes';
import type { Tab } from '@/runtime/workspace';

/**
 * Testing Library
 * advances a fake clock only when it sees Jest's (a global `jest` and a
 * faked setTimeout); otherwise waitFor polls on the faked setInterval, which
 * never fires. Undo with vi.useRealTimers() and vi.unstubAllGlobals().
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

export function fakeWorkspace() {
  return {
    subscribe: () => () => {},
    snapshot: { waiting: 0, tabs: [], full: null, tiles: null },
    open: vi.fn(async () => 'tab-1'),
    full: () => false,
    show: vi.fn(),
    dropKeys: vi.fn(),
    signal: new AbortController().signal,
    copy: new ProgramCopy(null, 'u_1'),
    opens: new OpenRate(),
    actions: new Actions(),
  };
}

export function renderSignedIn(
  ui: ReactNode,
  {
    api,
    lem = {},
    sharing,
    presence,
    toasts,
    sessions,
  }: {
    api: Partial<Api>;
    lem?: Partial<Lem>;
    sharing?: SharingStore;
    presence?: PresenceStore;
    toasts?: ToastStore;
    sessions?: SessionsSource;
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
    lock: fakeLock(),
    takePressedFor: () => null,
    takeAddTrip: () => null,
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
              <SessionsContext.Provider value={sessions ?? null}>
                <DialogsProvider>
                  {ui}
                  {toasts !== undefined && <Toasts />}
                </DialogsProvider>
              </SessionsContext.Provider>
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

/** The control plane's rule for an address it goes back to. */
export const SAFE_RETURN_TO = new RegExp(
  (
    JSON.parse(readFileSync(resolve(process.cwd(), '../../protocol/vectors/return-to-v1.json'), 'utf8')) as {
      pattern: string;
    }
  ).pattern,
);

/** As the control plane: where a step-up that was completed leaves the person. */
export function backFrom(url: string): string {
  const to = new URL(url, location.origin);
  expect(to.pathname).toBe('/auth/step-up');
  const back = to.searchParams.get('return_to') ?? '';
  expect(back).toMatch(SAFE_RETURN_TO);
  history.replaceState(null, '', back);
  takeTrip(sessionStorage);
  return location.pathname + location.search;
}

export function OpenDialog({ request }: { request: DialogRequest }) {
  const { open } = useDialogs();
  useEffect(() => open(request), [open, request]);
  return null;
}

/** `beside` is what the tiling would give the pane (none for a guest's). */
export function TestPaneHeader({
  tab,
  beside = null,
  narrow = false,
  width = 900,
  on = true,
  over = false,
  onEnter = () => {},
  onPress = () => {},
  zoom = () => {},
  close = () => {},
  add = { run: () => {}, refusal: null },
}: {
  tab: Tab | null;
  beside?: BesideAction | null;
  narrow?: boolean;
  width?: number;
  on?: boolean;
  over?: boolean;
  onEnter?: () => void;
  onPress?: ComponentProps<typeof PaneHeader>['onPress'];
  zoom?: PaneActions['zoom'];
  close?: () => void;
  add?: PaneActions['add'];
}) {
  const a: PaneActions = {
    canSplit: () => true,
    split: () => {},
    zoomed: false,
    zoom,
    close,
    even: null,
    nudge: {},
    moveTo: [],
    moveNew: () => {},
    full: () => {},
    beside,
    longSide: 'right',
    add,
  };
  return (
    <PaneHeader
      tab={tab}
      a={a}
      style={{}}
      compact={false}
      narrow={narrow}
      keyed={false}
      tone="plain"
      on={on}
      over={over}
      tried={false}
      shown
      width={width}
      frameWidth={width}
      onPress={onPress}
      onEnter={onEnter}
      onHeight={() => {}}
      exitFocus={null}
    />
  );
}
