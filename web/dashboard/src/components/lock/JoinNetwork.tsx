// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// With Lock on, a machine that was added is in the owner's network once a passkey has said so.

import { FingerprintIcon } from '@phosphor-icons/react';
import { useState, type ReactNode } from 'react';
import { Button } from '@lem/design-system/react/button';
import { cn } from '@lem/design-system/react/cn';
import { useLock } from '@/app-context';
import { useArming } from '@/lib/arming';
import { STANDING_TEXT } from '@/lock/keeper';
import { MAX_MACHINES } from '@/lock/roster';
import { Busy } from './AddPasskey';
import { useOpenToAll } from './OpenToAll';
import { FULL, listedIn, useBefore, useNetwork, useSigning } from './use-network';

// machineId: null until it is added. buttons: in place of what the flow ends with, while this is asked.
export function useJoinNetwork(machineId: string | null): { text: ReactNode; buttons: ReactNode } {
  const network = useNetwork();
  const isToKeep = useBefore().length > 0;
  const { machines } = useLock();
  const { busy, failed, sign } = useSigning();
  const [isOver, setOver] = useState(false);
  // The key that answers is not the one it was added with.
  const isChanged = machineId !== null && machines.get(machineId)?.stands === 'changed';
  const listed = network === null ? [] : listedIn(network);
  const isListed = machineId !== null && listed.includes(machineId);
  const asks =
    machineId !== null &&
    network !== null &&
    network.lastBy === null &&
    // A list of this one alone would put out all that wait to be kept.
    !isToKeep &&
    network.may.includes(machineId) &&
    !isListed &&
    !isChanged &&
    !isOver;
  const isFull = listed.length >= MAX_MACHINES;
  const opens = useOpenToAll(asks && !isFull ? listed : []);
  const shown = [machineId, ...listed, opens.shown].join(' ');
  const { armed, guard, say } = useArming(shown, !asks || isFull || busy);
  if (machineId === null) return { text: null, buttons: null };
  if (isListed) {
    // Added again under a new key, and nobody lets that one in.
    const isRekeyed = network?.rekeyed.includes(machineId) === true;
    return {
      text: (
        <p role="status" className={cn('text-sm text-muted-foreground', isRekeyed && 'text-red-700')}>
          {isRekeyed ? STANDING_TEXT.changed : 'In your network'}
        </p>
      ),
      buttons: null,
    };
  }
  if (!asks) return { text: null, buttons: null };
  if (isFull) return { text: <p className="text-sm text-muted-foreground">{FULL}</p>, buttons: null };
  return {
    text: (
      <div className="flex flex-col gap-1.5 text-sm">
        <p className="font-medium">Add it to your network?</p>
        {opens.text}
        {busy && <Busy>Waiting for your passkey…</Busy>}
        {failed !== null && (
          <p role="alert" className="text-red-700">
            {failed}
          </p>
        )}
      </div>
    ),
    buttons: (
      <>
        <Button variant="outline" disabled={busy} onClick={() => setOver(true)}>
          Not now
        </Button>
        <Button
          data-arm="join"
          disabled={busy || opens.isAsking}
          aria-disabled={!armed}
          onClick={guard('join', () => void sign([...listed, machineId], network))}
        >
          <FingerprintIcon aria-hidden="true" />
          {say('join', 'Use passkey')}
        </Button>
      </>
    ),
  };
}
