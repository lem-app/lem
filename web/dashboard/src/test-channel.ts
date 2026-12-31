// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// For tests only: the panes, the hidden connections and the inventory a MachineChannels goes by.

import { onTestFinished, vi } from 'vitest';
import type { InventoryItem, MachineSummary, TerminalItem } from '@/api/types';
import type { InventorySnapshot } from '@/lib/inventory';
import type { Lock } from '@/lock/keeper';
import type { Stop } from '@/lock/stop';
import type { ConnSnapshot, ConnStatus } from '@/runtime/connection';
import type { MachineKind, MachineSaid } from '@/runtime/frame-host';
import { MachineChannels, type MachineChannelsDeps } from '@/runtime/machine-channel';

class Watched {
  private readonly fns = new Set<() => void>();
  subscribe = (fn: () => void) => {
    this.fns.add(fn);
    return () => this.fns.delete(fn);
  };
  tell(): void {
    for (const fn of [...this.fns]) fn();
  }
}

export class FakeLink extends Watched {
  snapshot: { status: ConnStatus } & Pick<ConnSnapshot, 'needsRelay' | 'lock' | 'revoked' | 'refused'>;
  // What Lock stopped it for, and what is called once that is put right.
  stopped: { was: Stop; righted: () => void } | null = null;
  lock = {
    changed: (was: Stop, righted: () => void) => {
      this.stopped = { was, righted };
      return () => {
        this.stopped = null;
      };
    },
  };
  asked = new Map<MachineKind, (m: never) => void>();
  close = vi.fn<(why?: string) => void>(() => this.set('closed'));
  start = vi.fn(async () => {});
  host = {
    ask: (kind: MachineKind, to: ((m: never) => void) | null) => {
      if (to === null) this.asked.delete(kind);
      else this.asked.set(kind, to);
    },
  };

  constructor(
    readonly machineId: string,
    readonly terminal: string,
    status: ConnStatus = 'loading',
  ) {
    super();
    this.snapshot = { status };
  }

  set(
    status: ConnStatus,
    more: Pick<ConnSnapshot, 'needsRelay' | 'lock' | 'revoked' | 'refused'> = {},
  ): void {
    this.snapshot = { status, ...more };
    this.tell();
  }

  say(m: MachineSaid['sessions']): void {
    (this.asked.get('sessions') as ((m: MachineSaid['sessions']) => void) | undefined)?.(m);
  }
}

export function channels(machines: [MachineSummary, InventoryItem[]][], startLate = true, lock?: Lock) {
  const inventory = new Watched();
  let snap: InventorySnapshot;
  const setMachines = (list: [MachineSummary, InventoryItem[]][]) => {
    snap = {
      machines: { state: 'ok', value: list.map(([m]) => m) },
      active: list.map(([m]) => m),
      resources: Object.fromEntries(
        list.map(([m, resources]) => [
          m.machine_id,
          { state: 'ok', value: { machine_id: m.machine_id, state_id: 's', seq: 1, resources, unknown: [] } },
        ]),
      ),
      machinesRead: 1,
      read: {},
      apps: [],
      terminals: list.flatMap(([machine, items]) =>
        items.flatMap((item) =>
          item.ref.kind === 'terminal' ? [{ machine, item: item as TerminalItem }] : [],
        ),
      ),
      unreadable: [],
      loading: false,
    };
    inventory.tell();
  };
  setMachines(machines);
  const panes = new Watched();
  let tabs: unknown[] = [];
  const made: FakeLink[] = [];
  const over = new AbortController();
  const workspace = {
    lock,
    get snapshot() {
      return { tabs };
    },
    subscribe: panes.subscribe,
    signal: over.signal,
    machineConnection: vi.fn(async (machineId: string, t: TerminalItem) => {
      const link = new FakeLink(machineId, t.ref.id);
      made.push(link);
      return { conn: link, host: link.host, lock: link.lock };
    }),
  };
  const inv = { subscribe: inventory.subscribe, getSnapshot: () => snap };
  const c = new MachineChannels({ workspace, inventory: inv, startLate } as unknown as MachineChannelsDeps);
  // It listens to the document, which the tests of a file share.
  onTestFinished(c.close);
  const pane = (link: FakeLink, more: { guest?: unknown; kind?: 'terminal' | 'app' } = {}) => ({
    id: link.terminal,
    idle: null,
    machineId: link.machineId,
    ref: { kind: more.kind ?? 'terminal', id: link.terminal },
    guest: more.guest,
    conn: link,
    host: link.host,
  });
  return {
    c,
    made,
    // The hidden connections that are not closed.
    live: () => made.filter((l) => l.close.mock.calls.length === 0),
    setMachines,
    setPanes: (list: unknown[]) => {
      tabs = list;
      panes.tell();
    },
    pane,
    inventory: inv,
    signOut: () => over.abort(),
  };
}

export function setVisible(on: boolean): void {
  Object.defineProperty(document, 'visibilityState', {
    value: on ? 'visible' : 'hidden',
    configurable: true,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}
