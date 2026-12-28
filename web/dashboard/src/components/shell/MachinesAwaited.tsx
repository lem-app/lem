// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useContext, useEffect } from 'react';
import { useLock } from '@/app-context';
import { InventoryContext, useInventory } from '@/lib/inventory';

// The same whatever the person does: what they press, and when, is not the host's to know.
export const AWAIT_MS = 60_000;

// Nothing tells the page that a machine came online, and the list is read on focus. So while a machine it
// shows is offline, or the lock waits for one, a page in front reads the list again without one.
export function MachinesAwaited() {
  const inventory = useContext(InventoryContext);
  const { active } = useInventory();
  const { awaits } = useLock();
  const waits = awaits || active.some((m) => !m.online);
  useEffect(() => {
    if (inventory === null || !waits) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void inventory.lookAgain();
    }, AWAIT_MS);
    return () => window.clearInterval(timer);
  }, [waits, inventory]);
  return null;
}
