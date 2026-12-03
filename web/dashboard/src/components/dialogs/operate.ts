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
 * Stopping a terminal or deleting an app (operations terminal.stop and
 * app.delete), and renaming either (terminal.rename, app.rename), for the
 * resource and rename dialogs: the operation runs to its final
 * result, the machine's list is read until it shows the change
 * (awaitInventory), and the shared inventory is refreshed.
 *
 * While the list is read again, and when the machine never reported the
 * change, the machine's page says so (useListNotice): the dialog has closed
 * by then, and a list that still shows the terminal running must not pass
 * for current. The notice goes once the list shows the change, or on
 * Refresh.
 */

import { useCallback, useContext, useSyncExternalStore } from 'react';
import { awaitInventory, runOperation } from '@/api/operations';
import type { InventoryItem, OpError, OperationDoc } from '@/api/types';
import { WireError } from '@/api/wire';
import { useLem } from '@/app-context';
import { InventoryContext, useInventory, type InventoryStore } from '@/lib/inventory';
import type { CreateDeps } from './create';

export type OperateOutcome =
  | { ok: true; fresh: boolean }
  /** code: the engine's error code, when it answered (not for a lost one). */
  | { ok: false; message: string; code?: OpError['code'] };

/** What a machine's page says about its list after an operation. */
type ListNotice = { state: 'refreshing' } | { state: 'stale'; doc: OperationDoc };

/** Per shell (per InventoryStore): each machine's notice. */
class Notices {
  private map = new Map<string, ListNotice>();
  private readonly listeners = new Set<() => void>();
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  get = (machineId: string): ListNotice | undefined => this.map.get(machineId);
  set(machineId: string, n: ListNotice | null): void {
    if (n === null && !this.map.has(machineId)) return;
    const next = new Map(this.map);
    if (n === null) next.delete(machineId);
    else next.set(machineId, n);
    this.map = next;
    for (const fn of this.listeners) fn();
  }
}

const byStore = new WeakMap<InventoryStore, Notices>();
const outside = new Notices();
function notices(store: InventoryStore | null): Notices {
  if (store === null) return outside;
  let n = byStore.get(store);
  if (n === undefined) {
    n = new Notices();
    byStore.set(store, n);
  }
  return n;
}

/** Whether `list` shows what `doc` did (awaitInventory's test, on one read). */
export function shows(doc: OperationDoc, list: readonly InventoryItem[]): boolean {
  if (doc.kind === 'terminal.rename' || doc.kind === 'app.rename') {
    const r = list.find((x) => x.ref.id === doc.target.id);
    return r === undefined || r.label === doc.args.label;
  }
  if (doc.kind !== 'terminal.stop' && doc.kind !== 'app.delete') return true;
  const r = list.find((x) => x.ref.id === doc.target.id);
  if (doc.kind === 'app.delete') return r === undefined;
  return (
    r === undefined ||
    ('state' in r && r.state !== 'running' && r.state !== 'starting' && r.state !== 'stopping')
  );
}

/** Runs a terminal.stop, app.delete or rename, then reads the machine's list until it shows it. */
export async function operate(
  deps: CreateDeps,
  machineId: string,
  doc: OperationDoc,
  onRefreshing?: () => void,
): Promise<OperateOutcome> {
  const { api, signaling, signal, reloadMachine } = deps;
  try {
    const out = await runOperation(api, signaling, machineId, doc, undefined, { signal });
    if (!out.ok) return { ok: false, message: out.error.message, code: out.error.code };
    onRefreshing?.();
    const fresh = await awaitInventory(api, machineId, doc, out.target);
    await reloadMachine(machineId);
    return { ok: true, fresh };
  } catch (e) {
    return {
      ok: false,
      message:
        e instanceof WireError ? 'That value is not allowed.' : e instanceof Error ? e.message : 'Failed.',
    };
  }
}

/** operate with this sign-in's API, socket and inventory; it keeps the machine's notice. */
export function useOperate(): (machineId: string, doc: OperationDoc) => Promise<OperateOutcome> {
  const { api, signaling, workspace } = useLem();
  const { reloadMachine } = useInventory();
  const store = useContext(InventoryContext);
  return useCallback(
    async (machineId: string, doc: OperationDoc) => {
      const n = notices(store);
      const out = await operate(
        { api, signaling, signal: workspace.signal, reloadMachine },
        machineId,
        doc,
        () => n.set(machineId, { state: 'refreshing' }),
      );
      if (out.ok) n.set(machineId, out.fresh ? null : { state: 'stale', doc });
      else if (n.get(machineId)?.state === 'refreshing') n.set(machineId, null);
      return out;
    },
    [api, signaling, workspace, reloadMachine, store],
  );
}

/**
 * The machine's list notice: 'refreshing' while an operation's change is
 * awaited, 'stale' while the list shown still lacks it. `clear` drops it
 * (Refresh).
 */
export function useListNotice(machineId: string): {
  notice: 'refreshing' | 'stale' | null;
  clear: () => void;
} {
  const n = notices(useContext(InventoryContext));
  const notice = useSyncExternalStore(n.subscribe, () => n.get(machineId));
  const r = useInventory().resources[machineId];
  const clear = useCallback(() => n.set(machineId, null), [n, machineId]);
  if (notice === undefined) return { notice: null, clear };
  if (notice.state === 'refreshing') return { notice: 'refreshing', clear };
  // A list read since shows the change: nothing to say.
  if (r?.state === 'ok' && shows(notice.doc, r.value.resources)) return { notice: null, clear };
  return { notice: 'stale', clear };
}
