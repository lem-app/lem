// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon, TrashIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import { stepUpUrl } from '@/api/client';
import { useLem } from '@/app-context';
import { Button } from '@/components/ui/button';
import { Alert } from '@/components/ui/card';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useInventory } from '@/lib/inventory';
import { machinePath, navigate } from '@/lib/router';
import { leavePage, problemCode } from '@/lib/sharing';
import type { DialogProps } from './controller';

// Back from a step-up the dialog asked for: the machine's page opens it again, for one more click.
export const REMOVE_MACHINE_RESUME = 'remove=machine';

export function RemoveMachineDialog({ request, close }: DialogProps<'remove-machine'>) {
  const { api, lock } = useLem();
  const inv = useInventory();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { machineId } = request;
  const machine = inv.machine(machineId);
  if (machine === undefined || machine.status === 'revoked') return null;

  async function remove(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await api.revokeMachine(machineId);
      // It is gone either way: what this browser knows of it only lists it still.
      lock.forget(machineId).catch(() => {});
      close();
      void inv.reload();
      if (location.pathname === machinePath(machineId)) navigate('/machines');
    } catch (e) {
      setBusy(false);
      if (problemCode(e) === 'reauth_required') {
        leavePage.to(stepUpUrl(`${machinePath(machineId)}?${REMOVE_MACHINE_RESUME}`));
        return;
      }
      setError(e instanceof Error ? e.message : 'Failed.');
    }
  }
  return (
    <Dialog open role="alertdialog" size="sm" onOpenChange={(o) => !o && !busy && close()}>
      <DialogHeader>
        <DialogTitle>Remove {machine.alias}?</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <DialogDescription className="text-foreground">
          {machine.online
            ? 'Its terminals and apps close now, and Lem stops on it. This cannot be undone.'
            : 'It leaves your account now and cannot be undone. If it comes back online, Lem stops on it.'}
        </DialogDescription>
        {error !== null && <Alert variant="destructive">{error}</Alert>}
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" disabled={busy} data-autofocus onClick={close}>
          Cancel
        </Button>
        <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
          {busy ? (
            <CircleNotchIcon className="animate-spin" aria-hidden="true" />
          ) : (
            <TrashIcon aria-hidden="true" />
          )}
          {busy ? 'Removing…' : 'Remove'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
