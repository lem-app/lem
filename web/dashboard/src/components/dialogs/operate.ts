// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The dialog has closed by the time the list is read again: a list that still shows the
// terminal running must not pass for current, so the machine's page says so.

import { useCallback, useContext, useSyncExternalStore } from 'react';
import { awaitInventory, runOperation } from '@/api/operations';
import type { InventoryItem, OpError, OperationDoc } from '@/api/types';
import { WireError } from '@/api/wire';
import { useLem } from '@/app-context';
import { InventoryContext, useInventory, type InventoryStore } from '@/lib/inventory';
import type { CreateDeps } from './create';

export type OperateOutcome =
  { ok: true; fresh: boolean } | { ok: false; message: string; code?: OpError['code'] };

type ListNotice = { state: 'refreshing' } | { state: 'stale'; doc: OperationDoc };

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

export function shows(doc: OperationDoc, list: readonly InventoryItem[]): boolean {
  if (doc.kind === 'terminal.rename' || doc.kind === 'app.rename') {
    const r = list.find((x) => x.ref.id === doc.target.id);
    return r === undefined || ('label' in doc.args && r.label === doc.args.label);
  }
  if (doc.kind !== 'terminal.stop' && doc.kind !== 'app.delete') return true;
  const r = list.find((x) => x.ref.id === doc.target.id);
  if (doc.kind === 'app.delete') return r === undefined;
  return (
    r === undefined ||
    ('state' in r && r.state !== 'running' && r.state !== 'starting' && r.state !== 'stopping')
  );
}

export async function operate(
  deps: CreateDeps,
  machineId: string,
  doc: OperationDoc,
  onRefreshing?: () => void,
): Promise<OperateOutcome> {
  const { api, signaling, labels, signal, reloadMachine } = deps;
  try {
    const sent = labels === undefined ? doc : await labels.seal(machineId, doc);
    const out = await runOperation(api, signaling, machineId, sent, undefined, { signal });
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

export function useOperate(): (machineId: string, doc: OperationDoc) => Promise<OperateOutcome> {
  const { api, signaling, labels, workspace } = useLem();
  const { reloadMachine } = useInventory();
  const store = useContext(InventoryContext);
  return useCallback(
    async (machineId: string, doc: OperationDoc) => {
      const n = notices(store);
      const out = await operate(
        { api, signaling, labels, signal: workspace.signal, reloadMachine },
        machineId,
        doc,
        () => n.set(machineId, { state: 'refreshing' }),
      );
      if (out.ok) n.set(machineId, out.fresh ? null : { state: 'stale', doc });
      else if (n.get(machineId)?.state === 'refreshing') n.set(machineId, null);
      return out;
    },
    [api, signaling, labels, workspace, reloadMachine, store],
  );
}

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
  if (r?.state === 'ok' && shows(notice.doc, r.value.resources)) return { notice: null, clear };
  return { notice: 'stale', clear };
}
