// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { createContext, useContext, useMemo, useSyncExternalStore } from 'react';
import { ProblemError, type Api } from '@/api/client';
import type {
  AppItem,
  InventoryItem,
  MachineSummary,
  ResourceListResponse,
  ServiceItem,
  TerminalItem,
} from '@/api/types';
import type { Loaded } from '@/app-context';
import { upFirst } from '@/lib/resource-status';
import { stamp } from '@/lib/stamp';
import { placeholder } from '@/machine/names';

export const CONCURRENCY = 4;
export const REFOCUS_MS = 15_000;
export const LOOK_MS = 30_000;

export interface InventoryEntry<T extends InventoryItem = InventoryItem> {
  machine: MachineSummary;
  item: T;
}

export interface InventorySnapshot {
  machines: Loaded<MachineSummary[]>;
  active: MachineSummary[];
  resources: Readonly<Record<string, Loaded<ResourceListResponse>>>;
  machinesRead: number;
  read: Readonly<Record<string, number>>;
  apps: InventoryEntry<AppItem>[];
  terminals: InventoryEntry<TerminalItem>[];
  unreadable: { machine: MachineSummary; message: string }[];
  loading: boolean;
}

export interface Inventory extends InventorySnapshot {
  reload: () => Promise<void>;
  /** The machines alone; it throws when they cannot be read, and leaves what the page has. */
  reloadMachines: () => Promise<void>;
  reloadMachine: (machineId: string) => Promise<ResourceListResponse | null>;
  machine: (machineId: string) => MachineSummary | undefined;
}

const isTerminal = (r: InventoryItem): r is TerminalItem => r.ref.kind === 'terminal';
const isApp = (r: InventoryItem): r is AppItem => r.ref.kind === 'app';

function derive(
  machines: Loaded<MachineSummary[]>,
  resources: Readonly<Record<string, Loaded<ResourceListResponse>>>,
  machinesRead: number,
  read: Readonly<Record<string, number>>,
): InventorySnapshot {
  const active = machines.state === 'ok' ? machines.value.filter((m) => m.status === 'active') : [];
  const apps: InventoryEntry<AppItem>[] = [];
  const terminals: InventoryEntry<TerminalItem>[] = [];
  const unreadable: InventorySnapshot['unreadable'] = [];
  let loading = machines.state === 'loading';
  for (const machine of active) {
    const r = resources[machine.machine_id];
    if (r === undefined || r.state === 'loading') {
      loading = true;
      continue;
    }
    if (r.state === 'error') {
      unreadable.push({ machine, message: r.message });
      continue;
    }
    for (const item of r.value.resources) {
      if (isTerminal(item)) terminals.push({ machine, item });
      else if (isApp(item)) apps.push({ machine, item });
    }
  }
  return {
    machines,
    active,
    resources,
    machinesRead,
    read,
    apps: upFirst(apps),
    terminals: upFirst(terminals),
    unreadable,
    loading,
  };
}

function message(e: unknown): string {
  if (e instanceof ProblemError && e.problem.code === 'not_reported')
    return 'It has not reported its terminals and apps yet.';
  return e instanceof Error ? e.message : 'Failed to load.';
}

const unnamed = <T extends InventoryItem | ServiceItem>(r: T): T =>
  r.name === undefined ? r : { ...r, label: placeholder(r.ref.kind, r.ref.id) };

const hidden = (list: ResourceListResponse): ResourceListResponse => ({
  ...list,
  resources: list.resources.map(unnamed),
  ...(list.services && { services: list.services.map(unnamed) }),
  ...(list.links && { links: list.links.map((l) => ({ ...l, label: undefined })) }),
});

async function pool<T>(items: readonly T[], n: number, fn: (t: T) => Promise<unknown>): Promise<void> {
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) {
      const t = items[i];
      if (t !== undefined) await fn(t);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}

export class InventoryStore {
  private snap: InventorySnapshot = derive({ state: 'loading' }, {}, 0, {});
  private readonly listeners = new Set<() => void>();
  private readonly api: Pick<Api, 'machines' | 'resources'>;
  private readonly concurrency: number;
  private machinesGen = 0;
  private readonly readGen = new Map<string, number>();
  private readonly hides = new Map<string, number>();
  private lastLoad = 0;
  private readonly reading = new Map<string, number>();
  private readonly again = new Set<string>();
  private readers = 0;
  // Counts the times a person changed the access between the machines here.
  accessTurn = 0;
  private asksHeld = false;

  constructor(api: Pick<Api, 'machines' | 'resources'>, concurrency = CONCURRENCY) {
    this.api = api;
    this.concurrency = concurrency;
  }

  accessMoved = (): void => {
    this.accessTurn++;
    for (const fn of this.listeners) fn();
  };

  askHeld = (asks: boolean): void => {
    if (asks === this.asksHeld) return;
    this.asksHeld = asks;
    if (asks) void this.reload();
  };

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): InventorySnapshot => this.snap;

  private set(
    machines: Loaded<MachineSummary[]>,
    resources: InventorySnapshot['resources'],
    machinesRead = this.snap.machinesRead,
    read = this.snap.read,
  ): void {
    this.snap = derive(machines, resources, machinesRead, read);
    for (const fn of this.listeners) fn();
  }

  machine = (machineId: string): MachineSummary | undefined =>
    this.snap.machines.state === 'ok'
      ? this.snap.machines.value.find((m) => m.machine_id === machineId)
      : undefined;

  reload = async (): Promise<void> => {
    const gen = this.machinesGen + 1;
    this.lastLoad = Date.now();
    if (this.snap.machines.state === 'error') this.set({ state: 'loading' }, this.snap.resources);
    try {
      await this.reloadMachines();
    } catch (e) {
      if (gen === this.machinesGen) this.set({ state: 'error', message: message(e) }, this.snap.resources);
      return;
    }
    if (gen !== this.machinesGen) return;
    await pool(this.snap.active, this.concurrency, (m) => this.read(m.machine_id));
  };

  reloadMachines = (): Promise<void> => this.readMachines();

  private async readMachines(signal?: AbortSignal): Promise<void> {
    const gen = ++this.machinesGen;
    const at = stamp();
    const list = (await this.api.machines({ signal, held: this.asksHeld })).machines;
    if (gen !== this.machinesGen) return;
    const active = list.filter((m) => m.status === 'active');
    const resources: Record<string, Loaded<ResourceListResponse>> = {};
    for (const m of active)
      resources[m.machine_id] = this.snap.resources[m.machine_id] ?? { state: 'loading' };
    this.set({ state: 'ok', value: list }, resources, at);
  }

  reloadMachine = async (machineId: string): Promise<ResourceListResponse | null> => {
    const m = this.machine(machineId);
    if (m === undefined) {
      await this.reload();
      const r = this.snap.resources[machineId];
      return r?.state === 'ok' ? r.value : null;
    }
    if (m.status !== 'active') return null;
    return this.read(machineId);
  };

  // Names may be shown now, of many machines at once.
  readAgain = (machineId: string): void => {
    this.again.add(machineId);
    if (this.readers < this.concurrency) void this.readThose();
  };

  private async readThose(): Promise<void> {
    this.readers++;
    for (const id of this.again) {
      this.again.delete(id);
      await this.reloadMachine(id);
    }
    this.readers--;
  }

  // The names that a machine sealed go from what is held here, and from a read already on its way.
  hide = (machineId: string): void => {
    this.hides.set(machineId, (this.hides.get(machineId) ?? 0) + 1);
    const r = this.snap.resources[machineId];
    if (r?.state !== 'ok') return;
    this.set(this.snap.machines, {
      ...this.snap.resources,
      [machineId]: { state: 'ok', value: hidden(r.value) },
    });
  };

  private async read(machineId: string): Promise<ResourceListResponse | null> {
    const gen = (this.readGen.get(machineId) ?? 0) + 1;
    this.readGen.set(machineId, gen);
    const at = stamp();
    const hides = this.hides.get(machineId);
    this.reading.set(machineId, gen);
    let next: Loaded<ResourceListResponse>;
    try {
      const list = await this.api.resources(machineId);
      next = { state: 'ok', value: hides === this.hides.get(machineId) ? list : hidden(list) };
    } catch (e) {
      next = { state: 'error', message: message(e) };
    }
    if (this.reading.get(machineId) === gen) this.reading.delete(machineId);
    const value = next.state === 'ok' ? next.value : null;
    // A newer read of this machine, or the machine left the list meanwhile.
    if (this.readGen.get(machineId) !== gen || !(machineId in this.snap.resources)) return value;
    this.set(this.snap.machines, { ...this.snap.resources, [machineId]: next }, this.snap.machinesRead, {
      ...this.snap.read,
      [machineId]: at,
    });
    return value;
  }

  refresh = (minMs = REFOCUS_MS): void => {
    if (Date.now() - this.lastLoad >= minMs) void this.reload();
  };

  // The machines alone, and what is on those that came online since or were not read yet. What does
  // not answer is given up, or not asked again, so requests never pile up.
  lookAgain = async (): Promise<void> => {
    const up = new Set(this.snap.active.filter((m) => m.online).map((m) => m.machine_id));
    const given = new AbortController();
    const timer = setTimeout(() => given.abort(), LOOK_MS);
    try {
      await this.readMachines(given.signal);
    } catch {
      return;
    } finally {
      clearTimeout(timer);
    }
    const unread = this.snap.active.filter(
      (m) =>
        !this.reading.has(m.machine_id) &&
        (this.snap.resources[m.machine_id]?.state === 'loading' || (m.online && !up.has(m.machine_id))),
    );
    await pool(unread, this.concurrency, (m) => this.read(m.machine_id));
  };

  refreshOnFocus(win: Window = window, minMs = REFOCUS_MS): () => void {
    const onFocus = () => {
      if (win.document.visibilityState === 'visible') this.refresh(minMs);
    };
    win.addEventListener('focus', onFocus);
    win.document.addEventListener('visibilitychange', onFocus);
    return () => {
      win.removeEventListener('focus', onFocus);
      win.document.removeEventListener('visibilitychange', onFocus);
    };
  }
}

export const InventoryContext = createContext<InventoryStore | null>(null);

export function useInventory(): Inventory {
  const store = useContext(InventoryContext);
  if (store === null) throw new Error('useInventory outside the signed-in shell');
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return useMemo(
    () => ({
      ...snap,
      reload: store.reload,
      reloadMachines: store.reloadMachines,
      reloadMachine: store.reloadMachine,
      machine: store.machine,
    }),
    [snap, store],
  );
}
