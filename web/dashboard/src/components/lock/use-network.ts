// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useMemo } from 'react';
import { useLem, useLock } from '@/app-context';
import { removedHere } from '@/lib/removed';
import { passkeys, type LockView } from '@/lock/keeper';
import type { NetworkView } from '@/lock/network';
import { MAX_MACHINES } from '@/lock/roster';
import { useAttempt, type Attempt } from './attempt';
import { useActive } from './MachineNames';

export interface Signing extends Pick<Attempt, 'busy' | 'failed'> {
  // One touch: these are in the network, and no others. shown: what the person sees as they press.
  sign: (ids: readonly string[], shown: NetworkView) => Promise<boolean>;
}

export function useSigning(): Signing {
  const { lock } = useLem();
  const active = useActive();
  const { busy, failed, run } = useAttempt();
  return useMemo(
    () => ({
      busy,
      failed,
      sign: async (ids, shown) =>
        (await run((signal) => lock.signNetwork(shown.head, ids, passkeys(signal), active))) === 'done',
    }),
    [busy, failed, run, lock, active],
  );
}

// Null where the owner has no say in it: no machine keeps such a list, or this browser is not unlocked.
export function useNetwork(): NetworkView | null {
  const { state, network } = useLock();
  return state === 'open' ? network : null;
}

// Whom the network had before its list went, for the owner to keep. isNew: Lock was turned on just now, so there
// has been no list yet.
export function useBefore(isNew = false): readonly string[] {
  const network = useNetwork();
  const account = useLem().session.user.id;
  return useMemo(() => {
    if (network === null || network.head !== undefined) return [];
    const isFirst = isNew && network.may.length > 1;
    const were = network.were.length > 0 ? network.were : isFirst ? network.may : [];
    const removed = removedHere(account);
    return were.filter((id) => network.may.includes(id) && !removed.has(id));
  }, [network, isNew, account]);
}

export const FULL = `${MAX_MACHINES} machines is the most a network can have.`;

export const listedIn = (n: NetworkView): string[] => [...n.members, ...n.rekeyed];

export const listedNow = ({ state, network }: LockView): string[] =>
  state === 'open' && network !== null ? listedIn(network) : [];
