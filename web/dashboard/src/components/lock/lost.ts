// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { useLock } from '@/app-context';

// Whether the way back for lost passkeys is open. It stays when the pass ends under it, and when the last
// machine is off, for turning Lock on again is its last step. It closes when a passkey has worked after all,
// here or in another tab.
export function useLost(): [boolean, (open: boolean) => void] {
  const { until } = useLock();
  const [opened, setOpened] = useState<{ until: number } | null>(null);
  const over = opened !== null && until !== null && until > opened.until;
  if (over) setOpened(null);
  const set = useCallback((open: boolean) => setOpened(open ? { until: until ?? 0 } : null), [until]);
  return [opened !== null && !over, set];
}

// Where the focus goes as the way back closes, or it would be nowhere.
export function useBack(lost: boolean): RefObject<HTMLButtonElement | null> {
  const button = useRef<HTMLButtonElement>(null);
  const was = useRef(lost);
  useEffect(() => {
    if (was.current && !lost) button.current?.focus();
    was.current = lost;
  }, [lost]);
  return button;
}
