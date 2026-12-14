// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { Button } from '@/components/ui/button';
import { Alert } from '@/components/ui/card';
import { useInventory } from '@/lib/inventory';

/** The machines whose lists could not be read, one line each: never
 * silently left out of a page that lists every machine's resources. */
export function Unreadable() {
  const inv = useInventory();
  if (inv.unreadable.length === 0) return null;
  return (
    <Alert variant="warning" role="status">
      <ul className="flex flex-col gap-1">
        {inv.unreadable.map(({ machine, message }) => (
          <li key={machine.machine_id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span>
              Could not read <strong>{machine.alias}</strong>: {message}
            </span>
            <Button size="xs" variant="outline" onClick={() => void inv.reloadMachine(machine.machine_id)}>
              Try again
            </Button>
          </li>
        ))}
      </ul>
    </Alert>
  );
}
