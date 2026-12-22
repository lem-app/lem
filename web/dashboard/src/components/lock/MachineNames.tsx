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
