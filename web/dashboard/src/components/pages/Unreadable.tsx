// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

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
