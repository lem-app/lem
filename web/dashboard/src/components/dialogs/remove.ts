// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { MachineSummary } from '@/api/types';
import { useLem } from '@/app-context';
import { problemCode } from '@/lib/sharing';

/** An offline machine is removed only while it is still as `machine` says: last seen then. */
export function useRemoveMachine(): (machine: MachineSummary) => Promise<void> {
  const { api, lock } = useLem();
  return async ({ machine_id: id, online, last_seen }) => {
    await (online || last_seen === undefined ? api.revokeMachine(id) : api.revokeMachine(id, last_seen));
    // It is gone either way: what this browser knows of it only lists it still.
    lock.forget(id).catch(() => {});
  };
}

export const SEEN_SINCE = 'It has been online since, so it was not removed.';

export function whyNotRemoved(e: unknown): string {
  if (problemCode(e) === 'conflict') return SEEN_SINCE;
  return e instanceof Error ? e.message : 'Failed.';
}
