// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useSyncExternalStore } from 'react';
import { useLem } from '@/app-context';

// Beside a button that says what is under way, for as long as that waits for the allowance.
export function AllowanceNote() {
  const { actions } = useLem().workspace;
  const waiting = useSyncExternalStore(actions.subscribe, actions.waiting);
  return (
    <p role="status" className="text-xs text-muted-foreground empty:hidden">
      {waiting ? 'Too many requests in the last minute. Trying again for up to a minute.' : null}
    </p>
  );
}
