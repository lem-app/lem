// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { FingerprintIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import { Button } from '@lem/design-system/react/button';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lem/design-system/react/dialog';
import type { MachineSummary } from '@/api/types';
import { useLem } from '@/app-context';
import { Text } from '@/components/sharing/bits';
import { useArming } from '@/lib/arming';
import { removedHere } from '@/lib/removed';
import { Busy } from './AddPasskey';
import { MachineNames } from './MachineNames';
import { rowName } from './standing';
import { listedIn, listedNow, useNetwork, useSigning } from './use-network';

// Which of these a passkey has still to take out, by now.
export function useInNetwork(): (machines: readonly MachineSummary[]) => MachineSummary[] {
  const { lock } = useLem();
  return (machines) => {
    const listed = listedNow(lock.view);
    return machines.filter((m) => listed.includes(m.machine_id));
  };
}

export function LeaveNetworkDialog({
  machines,
  close,
}: {
  machines: readonly MachineSummary[];
  close: () => void;
}) {
  const network = useNetwork();
  const { busy, failed, sign } = useSigning();
  const [isSigned, setSigned] = useState(false);
  const account = useLem().session.user.id;
  const gone = new Set([...removedHere(account), ...machines.map((m) => m.machine_id)]);
  const stay = network === null ? [] : listedIn(network).filter((id) => !gone.has(id));
  const waiting = (network?.waiting ?? []).filter((id) => !gone.has(id));
  const { armed, guard, say } = useArming(stay.join(' '), isSigned || busy);
  const go = async () => {
    if (network !== null && (await sign(stay, network))) setSigned(true);
  };
  const [title, text] = !isSigned
    ? ['Remove from your network too?', 'Until then your other machines may still let it in.']
    : waiting.length > 0
      ? ['Not everywhere yet', 'Some machines may still let it in until they have the change.']
      : ['Out of your network', 'None of your machines lets it in.'];
  return (
    <Dialog open role={isSigned ? 'dialog' : 'alertdialog'} size="sm" onOpenChange={(o) => !o && close()}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription role="status">{text}</DialogDescription>
      </DialogHeader>
      <DialogBody className="gap-4 text-sm">
        <ul aria-label="Removed">
          {machines.map((m) => (
            <li key={m.machine_id}>
              <Text wrap value={rowName(m)} className="font-medium" />
            </li>
          ))}
        </ul>
        {isSigned && <MachineNames label="Waiting for a change" ids={waiting} />}
        {busy && <Busy>Waiting for your passkey…</Busy>}
        {failed !== null && (
          <p role="alert" className="text-red-700">
            {failed}
          </p>
        )}
      </DialogBody>
      <DialogFooter>
        {isSigned ? (
          <Button onClick={close}>Done</Button>
        ) : (
          <>
            <Button variant="outline" onClick={close}>
              Not now
            </Button>
            <Button
              data-arm="leave"
              disabled={busy}
              aria-disabled={!armed}
              onClick={guard('leave', () => void go())}
            >
              <FingerprintIcon aria-hidden="true" />
              {say('leave', 'Use passkey')}
            </Button>
          </>
        )}
      </DialogFooter>
    </Dialog>
  );
}
