// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useContext, useEffect } from 'react';
import { useLem, useSignInEnd } from '@/app-context';
import { AccessLoop } from '@/lib/access-loop';
import { InventoryContext } from '@/lib/inventory';
import { removedHere } from '@/lib/removed';

export function AccessDelivery() {
  const { api, signaling, workspace, lock, names, session } = useLem();
  const inventory = useContext(InventoryContext);
  const trusted = useSignInEnd() === null;
  const account = session.user.id;
  useEffect(() => {
    if (inventory === null) return;
    return new AccessLoop({
      lem: { api, signaling, workspace, lock, names },
      inventory,
      removed: () => removedHere(account),
      trusted,
    }).start();
  }, [api, signaling, workspace, lock, names, inventory, account, trusted]);
  return null;
}
