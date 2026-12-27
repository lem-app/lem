// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { MachineSummary } from '@/api/types';

export const UNSEEN_DAYS = 30;

export function unseen(machines: readonly MachineSummary[], now: number = Date.now()): MachineSummary[] {
  return machines.filter(
    (m) =>
      m.status === 'active' &&
      !m.online &&
      m.last_seen !== undefined &&
      now - m.last_seen >= UNSEEN_DAYS * 86_400_000,
  );
}

export const countMachines = (n: number): string => (n === 1 ? '1 machine' : `${n} machines`);
