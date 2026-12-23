// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useMemo } from 'react';
import type { MachineSummary } from '@/api/types';
import { useLock } from '@/app-context';
import { Text } from '@/components/sharing/bits';
import { useInventory } from '@/lib/inventory';
import { healthy } from '@/lock/keeper';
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

// Machines where the last Change may not hold yet. One that is not locked asks for no passkey, whatever
// is signed: orNotLocked names those too, and one that was off when last heard. Another browser may have
// locked that one since, so it can also be waiting for the Change.
export function useNotTaken(orNotLocked = false): string[] {
  const { machines, pending } = useLock();
  return useLockRows()
    .filter((r) => {
      const m = machines.get(r.id);
      if (r.stands === 'unlocked') return orNotLocked;
      return pending !== null || m?.behind === true || (orNotLocked && m?.off === true);
    })
    .map((r) => r.id);
}

// The machines of the account that took other Changes than this browser has. alone: none is left that has
// the same.
export function useSplit(): { machines: LockRow[]; alone: boolean } {
  const view = useLock();
  const rows = useLockRows();
  const ids = useActive().map((m) => m.machine_id);
  const machines = rows.filter((r) => r.split && ids.includes(r.id));
  return { machines, alone: machines.length > 0 && !healthy(view, ids) };
}

// Each name in a row of its own: inside a sentence of Lem's it could be worded to finish it.
export function MachineNames({ label, ids }: { label: string; ids: readonly string[] }) {
  const rows = useLockRows();
  const row = (id: string) => rows.find((r) => r.id === id);
  if (ids.length === 0) return null;
  return (
    <div className="flex flex-col gap-0.5">
      <p className="text-muted-foreground">{label}</p>
      <ul aria-label={label}>
        {ids.map((id) => (
          <li key={id} className="min-w-0">
            <Text
              wrap
              value={row(id)?.name ?? `Not in your list (${id.slice(-6)})`}
              className="font-medium text-foreground"
            />
            {row(id)?.split === true && <span className="block">Has different passkeys</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}
