// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useLem, useLock } from '@/app-context';
import type { OperateOutcome } from '@/components/dialogs/operate';
import type { HeldAt, Known } from '@/lib/access';
import { AccessRefused, listsOf, refusalText, type AccessOps } from '@/lib/access-ops';
import { hasServices } from '@/lib/access-view';
import { InventoryContext, useInventory } from '@/lib/inventory';
import { removedHere } from '@/lib/removed';
import { machinePath } from '@/lib/router';
import { typedPair, type TypedPair } from '@/lib/typed-names';
import { LockStop } from '@/lock/keeper';

const SERVICE = 'service';
const TO = 'to';

// Where a sign-in for giving access comes back to: the same choice, for one more press.
export function accessPath(machineId: string, id: string, to: readonly string[]): string {
  return `${machinePath(machineId)}?${new URLSearchParams({ [SERVICE]: id, [TO]: to.join(' ') })}`;
}

export function accessTrip(search: string): { id: string; to: string[] } | null {
  const q = new URLSearchParams(search);
  const id = q.get(SERVICE);
  return id === null ? null : { id, to: (q.get(TO) ?? '').split(' ').filter((x) => x !== '') };
}

export function useKnown(): Known {
  const lock = useLock();
  const { machines } = useInventory();
  const account = useLem().session.user.id;
  return useMemo(
    () => ({
      lock,
      machines: machines.state === 'ok' ? machines.value : [],
      removed: removedHere(account),
    }),
    [lock, machines, account],
  );
}

export function useLists() {
  const { resources } = useInventory();
  return useMemo(() => listsOf({ getSnapshot: () => ({ resources }) as never }), [resources]);
}

export function useAccessOps(): AccessOps {
  const { api, signaling, workspace, lock, names } = useLem();
  const inventory = useContext(InventoryContext);
  if (inventory === null) throw new Error('useAccessOps outside the signed-in shell');
  const known = useKnown();
  const now = useRef(known);
  now.current = known;
  return useMemo(
    () => ({ lem: { api, signaling, workspace, lock, names }, inventory, known: () => now.current }),
    [api, signaling, workspace, lock, names, inventory],
  );
}

export function useReachesOthers(): boolean {
  const store = useContext(InventoryContext);
  const [reaches, setReaches] = useState(false);
  useEffect(() => {
    if (store === null) return;
    const look = () => {
      const { active } = store.getSnapshot();
      setReaches(active.length > 1 && active.some((m) => hasServices(listsOf(store)(m.machine_id))));
    };
    look();
    return store.subscribe(look);
  }, [store]);
  return reaches;
}

// Access open to all has one ID at every machine that has it.
export const heldKey = ({ at, link }: HeldAt): string => `${at} ${link.id}`;

// What is typed for each, once it is read: a row that the machine signed has its name sealed.
export function usePairs(rows: readonly HeldAt[]): ReadonlyMap<string, TypedPair> {
  const { names } = useLem();
  // Read anew once a machine has given its key.
  const { resources } = useInventory();
  const [opened, setOpened] = useState<ReadonlyMap<string, TypedPair>>(new Map());
  useEffect(() => {
    let live = true;
    const read = async () => {
      const out = new Map<string, TypedPair>();
      for (const row of rows) {
        const pair = typedPair(row.link.label ?? (await names?.link(row.at, row.link)));
        if (pair !== null) out.set(heldKey(row), pair);
      }
      if (live) setOpened(out);
    };
    void read();
    return () => {
      live = false;
    };
  }, [names, rows, resources]);
  return opened;
}

export function accessTrouble(e: unknown): string {
  if (e instanceof AccessRefused && e.message !== '') return e.message;
  if (e instanceof LockStop) return 'The machine could not be checked. Try again.';
  return e instanceof Error ? e.message : 'Failed.';
}

type Failed = Extract<OperateOutcome, { ok: false }>;

// Without a code it is the page that speaks.
export const operateTrouble = ({ code, message }: Failed): string =>
  code === undefined || code === 'reauth_required' ? message : refusalText({ code, message });
