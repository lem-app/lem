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

/** Terminals (/terminals): every terminal on every active machine. */

import { Plus } from 'lucide-react';
import { PageHeader } from '@/components/brand';
import { useDialogs } from '@/components/dialogs/controller';
import { Button } from '@/components/ui/button';
import { useInventory } from '@/lib/inventory';
import { ResourceList } from './ResourceList';
import { Unreadable } from './Unreadable';

export function TerminalsPage() {
  const inv = useInventory();
  const dialogs = useDialogs();
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Terminals"
        description="Shells on your machines. They keep running when you close the tab."
        actions={
          <Button onClick={() => dialogs.open({ kind: 'terminal' })}>
            <Plus aria-hidden="true" />
            New terminal
          </Button>
        }
      />
      <Unreadable />
      <ResourceList label="Terminals" entries={inv.terminals} empty="No terminals yet." />
    </div>
  );
}
