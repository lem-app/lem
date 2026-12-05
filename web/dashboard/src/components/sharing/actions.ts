// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

/**
 * Stop sharing from where the owner sees who is connected (the tab's menu,
 * a name in the presence line, the full-screen pill): one click, no
 * confirmation, and no undo, since an undo would give access again without
 * the owner checking who it is (ADR-0010 §2.6). A note says it is done.
 */

import { useLem } from '@/app-context';
import type { ShareItem } from '@/api/types';
import { useSharing, useSharingStore } from '@/lib/share-store';
import { failText, granteeQuoted, terminalName, toastName } from '@/lib/sharing';
import { useToast } from '@/lib/toasts';

/** The owner's active shares of one terminal. */
export function useActiveShares(machineId: string, terminalId: string, mine: boolean): ShareItem[] {
  const { owned } = useSharing();
  if (!mine || owned.state !== 'ok') return [];
  return owned.value.filter(
    (s) => s.state === 'active' && s.machine_id === machineId && s.resource === terminalId,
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
    toast({ text: `Stopped sharing ${toastName(terminalName(s))} with ${who}. They were disconnected.` });
    void store?.refresh('owned');
    return true;
  };
}
