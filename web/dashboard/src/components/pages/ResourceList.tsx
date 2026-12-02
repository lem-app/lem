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

import { ResourceGrid } from '@/components/ResourceCard';
import { Skeleton } from '@/components/ui/card';
import { useInventory, type InventoryEntry } from '@/lib/inventory';

/** Cards from the inventory, a skeleton while it is first read, or `empty`. */
export function ResourceList({
  label,
  entries,
  empty,
}: {
  label: 'Apps' | 'Terminals';
  entries: InventoryEntry[];
  empty: string;
}) {
  const { loading } = useInventory();
  if (entries.length > 0) return <ResourceGrid label={label} entries={entries} />;
  if (loading)
    return (
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" role="status" aria-label={`Loading ${label}`}>
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-[118px] rounded-xl" />
        ))}
      </div>
    );
  return <p className="text-sm text-muted-foreground">{empty}</p>;
}
