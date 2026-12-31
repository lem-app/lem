// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon, TrashIcon } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { Button } from '@lem/design-system/react/button';
import { Alert } from '@lem/design-system/react/card';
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
import { ARM_MS } from '@/lib/arming';
import { useInventory } from '@/lib/inventory';
import { machinePath, navigate } from '@/lib/router';
import { leavePage, problemCode } from '@/lib/sharing';
import { useHoldDialog, type DialogProps } from './controller';
import { useRemoveMachine, whyNotRemoved } from './remove';

// Back from a step-up the dialog asked for: the machine's page opens it again, for one more click.
export const REMOVE_MACHINE_RESUME = 'remove=machine';

export function RemoveMachineDialog({
  request,
  close,
  onRemoved,
  signIn = () => leavePage.to(stepUpUrl(`${machinePath(request.machineId)}?${REMOVE_MACHINE_RESUME}`)),
}: DialogProps<'remove-machine'> & { onRemoved?: () => void; signIn?: () => void }) {
  const removeMachine = useRemoveMachine();
  const inv = useInventory();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [left, setLeft] = useState<readonly MachineSummary[] | null>(null);
  const inNetwork = useInNetwork();
  const { machineId } = request;
  const { reload } = inv;
  useHoldDialog(busy);
  useEffect(() => void reload(), [reload]);
  // A list that could not be read again takes neither the question nor the answer away.
  const [asked] = useState(() => inv.machine(machineId));
  const machine = inv.machine(machineId) ?? asked;
  const online = machine?.online;
  // Words that change under the person take no press meant for the ones before.
  const [read, setRead] = useState(online);
  if (read === undefined && online !== undefined) setRead(online);
  useEffect(() => {
    const t = setTimeout(() => setRead(online), ARM_MS);
    return () => clearTimeout(t);
  }, [online]);
  const done = () => {
    close();
    onRemoved?.();
  };
  if (left !== null) return <LeaveNetworkDialog machines={left} close={done} />;
  if (machine === undefined || machine.status === 'revoked') return null;

  async function remove(removed: MachineSummary): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await removeMachine(machineId);
      const leaves = inNetwork([removed]);
      if (leaves.length === 0) done();
      else setLeft(leaves);
      setBusy(false);
      void reload();
      if (location.pathname === machinePath(machineId)) navigate('/machines');
    } catch (e) {
      setBusy(false);
      if (problemCode(e) === 'reauth_required') {
        signIn();
        return;
      }
      setError(whyNotRemoved(e));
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
            ? 'It leaves your account now. This cannot be undone. Lem disconnects from it and stops there. Programs in its terminals may keep running.'
            : 'It leaves your account now. This cannot be undone. If it comes back online, Lem stops on it.'}
        </DialogDescription>
        {error !== null && <Alert variant="destructive">{error}</Alert>}
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" disabled={busy} data-autofocus onClick={close}>
          Cancel
        </Button>
        <Button variant="destructive" disabled={busy || read !== online} onClick={() => void remove(machine)}>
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
