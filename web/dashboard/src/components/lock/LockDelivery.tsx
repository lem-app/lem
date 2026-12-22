// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useContext, useEffect } from 'react';
import { useLem } from '@/app-context';
import { InventoryContext } from '@/lib/inventory';

// Tells the lock which machines are there each time the page reads its list, whatever page is open: a
// removed passkey still opens a machine that was away until the Change reaches it.
export function LockDelivery() {
  const { lock } = useLem();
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
  return null;
}
