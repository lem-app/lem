// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useMemo } from 'react';
import type { MachineSummary } from '@/api/types';
import { useLock } from '@/app-context';
import { Text } from '@/components/sharing/bits';
import { useInventory } from '@/lib/inventory';
import type { Standing } from '@/lock/keeper';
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

// Machines that may go on as if a Change that cuts others off had not been made: whatever has not signed
// that it took it. One that is silent has only said where it stood before, and one that answers under
// another key has said nothing.
const NOT_TAKEN: ReadonlySet<Standing> = new Set([
  'behind',
  'joining',
  'fork',
  'other',
  'unwritable',
  'key',
  'unknown',
]);
// These ask for no passkey at all: a Change is nothing to them.
const NOT_LOCKED: ReadonlySet<Standing> = new Set(['never', 'unlocked']);

export function useNotTaken(orNotLocked = false): string[] {
  const { pending } = useLock();
  return useLockRows()
    .filter(
      (r) =>
        NOT_TAKEN.has(r.stands) ||
        (orNotLocked && NOT_LOCKED.has(r.stands)) ||
        // Another browser may have locked it since it said so.
        (r.stands === 'never' && !r.reached) ||
        // While a Change is pending no machine has shown that it took it.
        (r.stands === 'locked' && (pending !== null || !r.reached)),
    )
    .map((r) => r.id);
}

export function MachineNames({ ids }: { ids: readonly string[] }) {
  const rows = useLockRows();
  const name = (id: string) => rows.find((r) => r.id === id)?.name ?? `a machine (${id.slice(-6)})`;
  return ids.map((id, i) => (
    <span key={id}>
      {i === 0 ? '' : i === ids.length - 1 ? ' and ' : ', '}
      <Text wrap value={name(id)} className="font-medium" />
    </span>
  ));
}
