// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useContext, useEffect } from 'react';
import { useLem, useLock } from '@/app-context';
import { InventoryContext, type InventoryStore } from '@/lib/inventory';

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
      if (document.visibilityState === 'visible') inventory.refresh(AWAIT_MS / 2);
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

// Tells the lock which machines are there each time the page reads its list, whatever page is open: a
// removed passkey still opens a machine that was away until the Change reaches it. The list is read on
// focus, and nothing tells the page that a machine came online. So while the lock waits for one, and
// only then, this reads the list too.
export function LockDelivery() {
  const { lock } = useLem();
  const { awaits } = useLock();
  const inventory = useContext(InventoryContext);
  useEffect(() => {
    if (inventory === null) return;
    let last: unknown;
    const tell = () => {
      const { machines } = inventory.getSnapshot();
      if (machines === last || machines.state !== 'ok') return;
      last = machines;
      lock.online(machines.value);
    };
    tell();
    return inventory.subscribe(tell);
  }, [lock, inventory]);
  useEffect(() => (inventory === null || !awaits ? undefined : readAgain(inventory)), [awaits, inventory]);
  return null;
}
