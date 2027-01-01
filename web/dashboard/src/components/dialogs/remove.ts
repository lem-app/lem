// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useLem } from '@/app-context';
import { noteRemoved } from '@/lib/removed';

/** With `lastSeen`, a machine that is online or was seen after it is refused with a conflict. */
export function useRemoveMachine(): (machineId: string, lastSeen?: number) => Promise<void> {
  const { api, lock, session } = useLem();
  return async (machineId, lastSeen) => {
    await api.revokeMachine(machineId, lastSeen);
    noteRemoved(session.user.id, machineId);
    // It is gone either way: what this browser knows of it only lists it still.
    lock.forget(machineId).catch(() => {});
  };
}

export function whyNotRemoved(e: unknown): string {
  return e instanceof Error ? e.message : 'Failed.';
}
