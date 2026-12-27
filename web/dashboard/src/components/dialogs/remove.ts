// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useLem } from '@/app-context';

export function useRemoveMachine(): (machineId: string) => Promise<void> {
  const { api, lock } = useLem();
  return async (machineId) => {
    await api.revokeMachine(machineId);
    // It is gone either way: what this browser knows of it only lists it still.
    lock.forget(machineId).catch(() => {});
  };
}
