// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useContext, useEffect } from 'react';
import { useLock } from '@/app-context';
import { InventoryContext, useInventory, type InventoryStore } from '@/lib/inventory';

// Between two readings of the list while a machine is waited for: at first, for how long, and at most.
export const AWAIT_MS = 20_000;
const AT_FIRST_MS = 5 * 60_000;
const AT_MOST_MS = 5 * 60_000;

// Reads the list by itself, less and less often: a machine may be in a drawer for good. The person at the
// page starts it anew.
function readAgain(inventory: InventoryStore): () => void {
  let since = Date.now();
  let wait = AWAIT_MS;
  let timer: ReturnType<typeof setTimeout>;
  const next = () => {
    timer = setTimeout(() => {
      if (document.visibilityState === 'visible') void inventory.lookAgain(AWAIT_MS / 2);
      wait = Date.now() - since < AT_FIRST_MS ? AWAIT_MS : Math.min(wait * 2, AT_MOST_MS);
      next();
    }, wait);
  };
  const anew = () => {
    since = Date.now();
    if (wait === AWAIT_MS) return;
    wait = AWAIT_MS;
    clearTimeout(timer);
    next();
  };
  next();
  const events = ['focus', 'pointerdown', 'keydown'] as const;
  for (const e of events) window.addEventListener(e, anew);
  return () => {
    clearTimeout(timer);
    for (const e of events) window.removeEventListener(e, anew);
  };
}

// Nothing tells the page that a machine came online, and the list is read on focus. So while a machine it
// shows is offline, or the lock waits for one, the list is read again without one.
export function MachinesAwaited() {
  const inventory = useContext(InventoryContext);
  const { active } = useInventory();
  const { awaits } = useLock();
  const waits = awaits || active.some((m) => !m.online);
  useEffect(() => (inventory === null || !waits ? undefined : readAgain(inventory)), [waits, inventory]);
  return null;
}
