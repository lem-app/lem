// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useMemo } from 'react';
import type { MachineSummary } from '@/api/types';
import { useLock } from '@/app-context';
import { Text } from '@/components/sharing/bits';
import { useInventory } from '@/lib/inventory';
import type { Passkey } from '@/lock/statements';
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

export interface Side {
  // Null for the one this browser is on.
  id: string | null;
  machines: LockRow[];
  passkeys: readonly Passkey[];
}

const withUs = (r: LockRow) => r.on && !r.stuck;

// The sides of a split, this browser's first, and none where there is no split. Of every machine this browser
// knows: the control plane could leave one off its list to hide it.
export function useSides(): Side[] {
  const { state, passkeys } = useLock();
  const rows = useLockRows();
  const others = new Map<string, Side>();
  for (const r of rows) {
    if (r.branch === null) continue;
    const side = others.get(r.branch.id);
    if (side === undefined) others.set(r.branch.id, { ...r.branch, machines: [r] });
    else side.machines.push(r);
  }
  if (state === 'off' || others.size === 0) return [];
  const ours = passkeys.filter((p) => p.state === 'in' || p.state === 'removing');
  return [{ id: null, machines: rows.filter(withUs), passkeys: ours }, ...others.values()];
}

// Split, with no machine in the account that would take a Change made here.
export function useStranded(): boolean {
  const split = useSides().length > 0;
  const active = useActive().map((m) => m.machine_id);
  const rows = useLockRows();
  return split && !rows.some((r) => withUs(r) && active.includes(r.id));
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
            <Apart row={row(id)} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function Apart({ row }: { row: LockRow | undefined }) {
  if (row === undefined || !(row.split || row.unread)) return null;
  return <span className="block">{row.split ? 'Has different passkeys' : 'Could not be checked'}</span>;
}
