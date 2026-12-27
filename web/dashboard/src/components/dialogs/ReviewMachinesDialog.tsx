// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon, TrashIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import { stepUpUrl } from '@/api/client';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useInventory } from '@/lib/inventory';
import { leavePage, problemCode } from '@/lib/sharing';
import { countMachines, unseen, UNSEEN_DAYS } from '@/lib/unseen';
import { since } from '@/lib/utils';
import type { DialogProps } from './controller';
import { useRemoveMachine } from './remove';

// Back from a step-up the dialog asked for: the Machines page opens it again, with nothing ticked.
export const REVIEW_MACHINES_RESUME = 'review=machines';

export function ReviewMachinesDialog({ close }: DialogProps<'review-machines'>) {
  const inv = useInventory();
  const removeMachine = useRemoveMachine();
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [failed, setFailed] = useState<Readonly<Record<string, string>>>({});
  const [busy, setBusy] = useState(false);
  const listed = inv.machines.state === 'ok' ? unseen(inv.machines.value) : [];
  const chosen = listed.filter((m) => ticked.has(m.machine_id));

  function tick(machineId: string, on: boolean): void {
    const next = new Set(ticked);
    if (on) next.add(machineId);
    else next.delete(machineId);
    setTicked(next);
  }

  async function remove(): Promise<void> {
    setBusy(true);
    const errors: Record<string, string> = {};
    for (const { machine_id: id } of chosen) {
      try {
        await removeMachine(id);
      } catch (e) {
        if (problemCode(e) === 'reauth_required') {
          leavePage.to(stepUpUrl(`/machines?${REVIEW_MACHINES_RESUME}`));
          return;
        }
        errors[id] = e instanceof Error ? e.message : 'Failed.';
      }
    }
    if (Object.keys(errors).length === 0) close();
    setFailed(errors);
    await inv.reload();
    setBusy(false);
  }

  return (
    <Dialog open size="sm" onOpenChange={(o) => !o && !busy && close()}>
      <DialogHeader>
        <DialogTitle>Not seen for {UNSEEN_DAYS} days</DialogTitle>
        <DialogDescription>
          Machines you remove leave your account now, and this cannot be undone. If one comes back online, Lem
          stops on it.
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        <ul className="divide-y divide-border" aria-label={`Not seen for ${UNSEEN_DAYS} days`}>
          {listed.map((m) => (
            <li key={m.machine_id}>
              <label className="flex cursor-pointer items-center gap-3 py-2.5 max-md:min-h-11">
                <input
                  type="checkbox"
                  className="size-4 shrink-0 accent-foreground"
                  checked={ticked.has(m.machine_id)}
                  disabled={busy}
                  onChange={(e) => tick(m.machine_id, e.target.checked)}
                />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate text-sm font-medium">{m.alias}</span>
                  <span className="text-xs text-muted-foreground">
                    {m.last_seen !== undefined && `Last seen ${since(m.last_seen)}`}
                  </span>
                  {failed[m.machine_id] !== undefined && (
                    <span role="alert" className="text-xs text-red-700">
                      {failed[m.machine_id]}
                    </span>
                  )}
                </span>
              </label>
            </li>
          ))}
        </ul>
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" disabled={busy} data-autofocus onClick={close}>
          Cancel
        </Button>
        <Button variant="destructive" disabled={busy || chosen.length === 0} onClick={() => void remove()}>
          {busy ? (
            <CircleNotchIcon className="animate-spin" aria-hidden="true" />
          ) : (
            <TrashIcon aria-hidden="true" />
          )}
          {busy ? 'Removing…' : chosen.length === 0 ? 'Remove' : `Remove ${countMachines(chosen.length)}`}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
