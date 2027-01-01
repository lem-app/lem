// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon, TrashIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import { Button } from '@lem/design-system/react/button';
import { cn } from '@lem/design-system/react/cn';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lem/design-system/react/dialog';
import { stepUpUrl } from '@/api/client';
import type { MachineSummary } from '@/api/types';
import { LeaveNetworkDialog, useInNetwork } from '@/components/lock/LeaveNetwork';
import { useInventory } from '@/lib/inventory';
import { leavePage, problemCode } from '@/lib/sharing';
import { countMachines, unseen, UNSEEN_DAYS } from '@/lib/unseen';
import { since } from '@/lib/utils';
import { useHoldDialog, type DialogProps } from './controller';
import { useRemoveMachine, whyNotRemoved } from './remove';

// Back from a step-up the dialog asked for: the Machines page opens it again, with nothing ticked.
export const REVIEW_MACHINES_RESUME = 'review=machines';

const SEEN_SINCE = 'It has been online since, so it was not removed.';

export function ReviewMachinesDialog({ close }: DialogProps<'review-machines'>) {
  const inv = useInventory();
  const removeMachine = useRemoveMachine();
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [notes, setNotes] = useState<Readonly<Record<string, string>>>({});
  // From the press on: a machine that comes back online keeps its row, which says so.
  const [asked, setAsked] = useState<readonly MachineSummary[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [left, setLeft] = useState<readonly MachineSummary[] | null>(null);
  const inNetwork = useInNetwork();
  useHoldDialog(busy);
  const listed = asked ?? (inv.machines.state === 'ok' ? unseen(inv.machines.value) : []);
  const chosen = listed.filter((m) => ticked.has(m.machine_id));

  function tick(machineId: string, on: boolean): void {
    const next = new Set(ticked);
    if (on) next.add(machineId);
    else next.delete(machineId);
    setTicked(next);
  }

  function seenSince({ machine_id: id, last_seen }: MachineSummary): boolean {
    const now = inv.machine(id);
    return now?.status === 'active' && (now.online || now.last_seen !== last_seen);
  }

  async function remove(): Promise<void> {
    setBusy(true);
    setAsked(listed);
    const kept: Record<string, string> = {};
    try {
      await inv.reloadMachines();
      for (const m of chosen) {
        if (seenSince(m)) {
          kept[m.machine_id] = SEEN_SINCE;
          continue;
        }
        try {
          await removeMachine(m.machine_id, m.last_seen ?? 0);
        } catch (e) {
          if (problemCode(e) === 'reauth_required') {
            leavePage.to(stepUpUrl(`/machines?${REVIEW_MACHINES_RESUME}`));
            return;
          }
          kept[m.machine_id] = problemCode(e) === 'conflict' ? SEEN_SINCE : whyNotRemoved(e);
        }
      }
    } catch (e) {
      for (const m of chosen) kept[m.machine_id] = whyNotRemoved(e);
    }
    const leaves = inNetwork(chosen.filter((m) => kept[m.machine_id] === undefined));
    if (leaves.length > 0) setLeft(leaves);
    void inv.reload();
    if (Object.keys(kept).length === 0) {
      if (leaves.length === 0) close();
      setBusy(false);
      return;
    }
    setNotes(kept);
    setAsked(listed.filter((m) => !ticked.has(m.machine_id) || kept[m.machine_id] !== undefined));
    setTicked(new Set(Object.keys(kept).filter((id) => kept[id] !== SEEN_SINCE)));
    setBusy(false);
  }

  if (left !== null)
    return (
      <LeaveNetworkDialog
        machines={left}
        close={Object.keys(notes).length > 0 ? () => setLeft(null) : close}
      />
    );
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
                  disabled={busy || notes[m.machine_id] === SEEN_SINCE}
                  onChange={(e) => tick(m.machine_id, e.target.checked)}
                />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate text-sm font-medium">{m.alias}</span>
                  {notes[m.machine_id] !== SEEN_SINCE && (
                    <span className="text-xs text-muted-foreground">
                      {m.last_seen !== undefined && `Last seen ${since(m.last_seen)}`}
                    </span>
                  )}
                  {notes[m.machine_id] !== undefined && (
                    <span
                      role="alert"
                      className={cn('text-xs', notes[m.machine_id] !== SEEN_SINCE && 'text-red-700')}
                    >
                      {notes[m.machine_id]}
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
