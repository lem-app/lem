// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// No confirmation and no undo: an undo would give access again without the owner checking who it
// is.

import { useEffect, useMemo } from 'react';
import { useLem, useLock, type Loaded } from '@/app-context';
import type { ShareItem } from '@/api/types';
import { useInventory } from '@/lib/inventory';
import { useSharing, useSharingStore } from '@/lib/share-store';
import { failText, granteeQuoted, machineName, resourceName, toastName } from '@/lib/sharing';
import { useToast } from '@/lib/toasts';
import { machineEnded, report, seenAll, underLock, type Seen } from '@/lock/shares';

export function useActiveShares(machineId: string, resourceId: string, mine: boolean): ShareItem[] {
  const { owned } = useSharing();
  if (!mine || owned.state !== 'ok') return [];
  return owned.value.filter(
    (s) => s.state === 'active' && s.machine_id === machineId && s.resource === resourceId,
  );
}

// The owner's shares, each as its machine holds it where Lock is on.
export function useOwnedSeen(): Loaded<Seen[]> {
  const { owned } = useSharing();
  const { lock } = useLem();
  const view = useLock();
  const inv = useInventory();
  return useMemo(
    () =>
      owned.state === 'ok'
        ? { state: 'ok', value: seenAll(owned.value, lock, (id) => inv.machine(id)?.alias) }
        : owned,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the lock's answers change with its view
    [owned, lock, view, inv],
  );
}

// Asks these machines once what they hold, where Lock is on. Nothing is asked with Lock off.
export function useReports(machineIds: readonly string[]): void {
  const { lock } = useLem();
  const view = useLock();
  const ids = [...new Set(machineIds)]
    .filter((id) => underLock(view, id))
    .sort()
    .join(' ');
  useEffect(() => {
    // No answer leaves the shares shown as not confirmed.
    for (const id of ids.split(' ')) if (id !== '') report(lock, id).catch(() => {});
  }, [lock, ids]);
}

export function useStopSharing(): (s: ShareItem) => Promise<boolean> {
  const { api, lock } = useLem();
  const store = useSharingStore();
  const toast = useToast();
  return async (s) => {
    const who = granteeQuoted(s);
    const since = Date.now();
    try {
      await api.revokeShare(s.id);
    } catch (e) {
      toast({ text: `Couldn't stop sharing with ${who}. ${failText(e)}`, tone: 'warning' });
      return false;
    }
    void store?.refresh('owned');
    if (underLock(lock.view, s.machine_id) && !(await machineEnded(lock, s.machine_id, s.id, since))) {
      toast({
        text: `${toastName(machineName(s))} hasn't confirmed that it stopped sharing ${toastName(resourceName(s))} with ${who}.`,
        tone: 'warning',
      });
      return true;
    }
    toast({ text: `Stopped sharing ${toastName(resourceName(s))} with ${who}. They were disconnected.` });
    return true;
  };
}
