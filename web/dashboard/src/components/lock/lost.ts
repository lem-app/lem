// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useCallback, useState } from 'react';
import { useLock } from '@/app-context';

// Whether the way back for lost passkeys is open. It stays when the pass ends under it, and closes when a
// passkey has worked after all, here or in another tab, or when no lock is left to come back to.
export function useLost(): [boolean, (open: boolean) => void] {
  const { state, until } = useLock();
  const [opened, setOpened] = useState<{ until: number } | null>(null);
  const over = opened !== null && (state === 'off' || (until !== null && until > opened.until));
  if (over) setOpened(null);
  const set = useCallback((open: boolean) => setOpened(open ? { until: until ?? 0 } : null), [until]);
  return [opened !== null && !over, set];
}
