// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useMemo } from 'react';
import type { MachineSummary } from '@/api/types';
import { useLock } from '@/app-context';
import { Text } from '@/components/sharing/bits';
import { useInventory } from '@/lib/inventory';
import { lockRows, type LockRow } from './standing';

const NONE: readonly MachineSummary[] = [];

export function useListed(): readonly MachineSummary[] {
  const { machines } = useInventory();
  return machines.state === 'ok' ? machines.value : NONE;
}

// Those to hand a Change to, and whose shares it ends.
export function useActive(): MachineSummary[] {
  const listed = useListed();
  return useMemo(() => listed.filter((m) => m.status === 'active'), [listed]);
}

// Every machine this browser knows, those the control plane left off its list included.
export function useLockRows(): LockRow[] {
  const view = useLock();
  const listed = useListed();
  return useMemo(() => lockRows(view, listed), [view, listed]);
}

// Machines that have not shown that they took the last Change, so it may not hold there yet. One that is
// not locked asks for no passkey, whatever is signed: orNotLocked names those too.
export function useNotTaken(orNotLocked = false): string[] {
  const { machines, pending } = useLock();
  const taken = (r: LockRow) =>
    pending === null && r.word === 'Locked' && machines.get(r.id)?.stands === 'locked';
  return useLockRows()
    .filter((r) => (r.off ? orNotLocked : !taken(r)))
    .map((r) => r.id);
}

// Each name in a row of its own: inside a sentence of Lem's it could be worded to finish it.
export function MachineNames({ label, ids }: { label: string; ids: readonly string[] }) {
  const rows = useLockRows();
  const name = (id: string) => rows.find((r) => r.id === id)?.name ?? `Not in your list (${id.slice(-6)})`;
  if (ids.length === 0) return null;
  return (
    <div className="flex flex-col gap-0.5">
      <p className="text-muted-foreground">{label}</p>
      <ul aria-label={label}>
        {ids.map((id) => (
          <li key={id} className="min-w-0">
            <Text wrap value={name(id)} className="font-medium text-foreground" />
          </li>
        ))}
      </ul>
    </div>
  );
}
