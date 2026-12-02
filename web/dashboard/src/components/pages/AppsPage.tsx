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

/** Apps (/apps): every app on every active machine. */

import { Plus } from 'lucide-react';
import { PageHeader } from '@/components/brand';
import { useDialogs } from '@/components/dialogs/controller';
import { Button } from '@/components/ui/button';
import { useInventory } from '@/lib/inventory';
import { ResourceList } from './ResourceList';
import { Unreadable } from './Unreadable';

export function AppsPage() {
  const inv = useInventory();
  const dialogs = useDialogs();
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Apps"
        description="Web apps on your machines, each opened on its own isolated origin."
        actions={
          <Button onClick={() => dialogs.open({ kind: 'app' })}>
            <Plus aria-hidden="true" />
            Connect app
          </Button>
        }
      />
      <Unreadable />
      <ResourceList label="Apps" entries={inv.apps} empty="No apps connected yet." />
    </div>
  );
}
