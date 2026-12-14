// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/**
 * Stop sharing from where the owner sees who is connected (the tab's menu,
 * a name in the presence line, the full-screen pill): one click, no
 * confirmation, and no undo, since an undo would give access again without
 * the owner checking who it is. A note says it is done.
 */

import { useLem } from '@/app-context';
import type { ShareItem } from '@/api/types';
import { useSharing, useSharingStore } from '@/lib/share-store';
import { failText, granteeQuoted, resourceName, toastName } from '@/lib/sharing';
import { useToast } from '@/lib/toasts';

/** The owner's active shares of one terminal. */
export function useActiveShares(machineId: string, resourceId: string, mine: boolean): ShareItem[] {
  const { owned } = useSharing();
  if (!mine || owned.state !== 'ok') return [];
  return owned.value.filter(
    (s) => s.state === 'active' && s.machine_id === machineId && s.resource === resourceId,
  );
}

/** Ends a share at once; resolves whether it did. */
export function useStopSharing(): (s: ShareItem) => Promise<boolean> {
  const { api } = useLem();
  const store = useSharingStore();
  const toast = useToast();
  return async (s) => {
    const who = granteeQuoted(s);
    try {
      await api.revokeShare(s.id);
    } catch (e) {
      toast({ text: `Couldn't stop sharing with ${who}. ${failText(e)}`, tone: 'warning' });
      return false;
    }
    toast({ text: `Stopped sharing ${toastName(resourceName(s))} with ${who}. They were disconnected.` });
    void store?.refresh('owned');
    return true;
  };
}
