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

/**
 * The inventory: the user's machines and, per active machine, its terminals
 * and apps, as the control plane has them (GET /v1/machines, then
 * GET /v1/machines/{id}/resources per machine). One store per signed-in
 * shell, shared by every page and dialog (InventoryContext), so a page and a
 * dialog never read the same list twice.
 *
 * What the CP answers, and so what this shows:
 * - A removed (revoked) machine still answers its last stored list; it is
 *   not read here, as nothing on it can be opened.
 * - An offline machine answers its last stored list (the CP's cache); its
 *   entries carry the machine, whose `online` says so, and come after the
 *   online machines' (lib/resource-status.ts says how they are shown).
 * - A machine that never reported answers 409 not_reported; an unknown or
 *   foreign one 404 not_found. Either is that machine's error, never the
 *   others': each machine loads (and fails) on its own.
 * - The CP sets no rate limit on these reads, nor does the hosted proxy
 *   (deploy/nginx: /v1/ is not limited); they still go at most
 *   CONCURRENCY at a time.
 *
 * A refresh keeps what is shown until the new answer arrives. The lists are
 * read again when the window regains focus or the page changes (the shell
 * calls refresh), at most every REFOCUS_MS: a machine enrolled meanwhile, or
 * a terminal made elsewhere, shows without a reload.
 */

import { createContext, useContext, useMemo, useSyncExternalStore } from 'react';
import { ProblemError, type Api } from '@/api/client';
import type { AppItem, InventoryItem, MachineSummary, ResourceListResponse, TerminalItem } from '@/api/types';
import type { Loaded } from '@/app-context';
import { upFirst } from '@/lib/resource-status';
import { stamp } from '@/lib/stamp';

/** Resource lists read at once, at most. */
export const CONCURRENCY = 4;
/** On focus or a page change, the lists are read again if older than this. */
export const REFOCUS_MS = 15_000;

/** One terminal or app, with the machine it runs on. */
export interface InventoryEntry<T extends InventoryItem = InventoryItem> {
  machine: MachineSummary;
  item: T;
}

export interface InventorySnapshot {
  /** Every machine of the user, removed ones included. */
  machines: Loaded<MachineSummary[]>;
  /** Active machines only (status 'active'). */
  active: MachineSummary[];
  /** Per active machine, by machine_id: its list, loading, or its error. */
  resources: Readonly<Record<string, Loaded<ResourceListResponse>>>;
  /** When the machines shown were read: the read's stamp (lib/stamp.ts),
   * taken as it started; 0 before. */
  machinesRead: number;
  /** Likewise per machine's list shown. */
  read: Readonly<Record<string, number>>;
  /** Every app on every active machine whose list was read, in machine
   * order, those of online machines first (upFirst). */
  apps: InventoryEntry<AppItem>[];
  /** Every terminal, likewise. */
  terminals: InventoryEntry<TerminalItem>[];
  /** The active machines whose list could not be read, and why. */
  unreadable: { machine: MachineSummary; message: string }[];
  /** The machines, or a machine's list, have not been read yet (a refresh
   * of what is shown is not loading). */
  loading: boolean;
}

export interface Inventory extends InventorySnapshot {
  /** Reads the machines, then every active machine's list. */
  reload: () => Promise<void>;
  /** Reads one machine's list again; resolves to it, or null if it could
   * not be read. A machine not known yet (just enrolled) reloads all. */
  reloadMachine: (machineId: string) => Promise<ResourceListResponse | null>;
  /** A machine by ID, once the machines are loaded. */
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
  private lastLoad = 0;

  constructor(api: Pick<Api, 'machines' | 'resources'>, concurrency = CONCURRENCY) {
    this.api = api;
    this.concurrency = concurrency;
  }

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
    const gen = ++this.machinesGen;
    const at = stamp();
    this.lastLoad = Date.now();
    if (this.snap.machines.state === 'error') this.set({ state: 'loading' }, this.snap.resources);
    let list: MachineSummary[];
    try {
      list = (await this.api.machines()).machines;
    } catch (e) {
      if (gen === this.machinesGen) this.set({ state: 'error', message: message(e) }, this.snap.resources);
      return;
    }
    if (gen !== this.machinesGen) return;
    const active = list.filter((m) => m.status === 'active');
    // What is shown stays until its new answer; a machine gone or removed
    // leaves.
    const resources: Record<string, Loaded<ResourceListResponse>> = {};
    for (const m of active)
      resources[m.machine_id] = this.snap.resources[m.machine_id] ?? { state: 'loading' };
    this.set({ state: 'ok', value: list }, resources, at);
    await pool(active, this.concurrency, (m) => this.read(m.machine_id));
  };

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

  private async read(machineId: string): Promise<ResourceListResponse | null> {
    const gen = (this.readGen.get(machineId) ?? 0) + 1;
    this.readGen.set(machineId, gen);
    const at = stamp();
    let next: Loaded<ResourceListResponse>;
    try {
      next = { state: 'ok', value: await this.api.resources(machineId) };
    } catch (e) {
      next = { state: 'error', message: message(e) };
    }
    const value = next.state === 'ok' ? next.value : null;
    // A newer read of this machine, or the machine left the list meanwhile.
    if (this.readGen.get(machineId) !== gen || !(machineId in this.snap.resources)) return value;
    this.set(this.snap.machines, { ...this.snap.resources, [machineId]: next }, this.snap.machinesRead, {
      ...this.snap.read,
      [machineId]: at,
    });
    return value;
  }

  /** Reads everything again if the last read started `minMs` ago or more. */
  refresh = (minMs = REFOCUS_MS): void => {
    if (Date.now() - this.lastLoad >= minMs) void this.reload();
  };

  /** Reads again when the window regains focus, at most every `minMs`.
   * Returns the function that stops it. */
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

/** The shared inventory; re-renders when it changes. */
export function useInventory(): Inventory {
  const store = useContext(InventoryContext);
  if (store === null) throw new Error('useInventory outside the signed-in shell');
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return useMemo(
    () => ({
      ...snap,
      reload: store.reload,
      reloadMachine: store.reloadMachine,
      machine: (id: string) =>
        snap.machines.state === 'ok' ? snap.machines.value.find((m) => m.machine_id === id) : undefined,
    }),
    [snap, store],
  );
}
