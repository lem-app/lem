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

import type { ReactNode } from 'react';
import { Collapsible } from '@/components/Collapsible';
import { ResourceGrid } from '@/components/ResourceCard';
import { Skeleton } from '@/components/ui/card';
import type { InventoryEntry } from '@/lib/inventory';
import { splitStopped } from '@/lib/resource-status';
import { Empty } from './Section';

/** Placeholder cards while the lists are first read. */
export function CardsLoading({ label, count = 3 }: { label: string; count?: number }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" role="status" aria-label={`Loading ${label}`}>
      {Array.from({ length: count }, (_, i) => (
        <Skeleton key={i} className="h-[118px] rounded-xl" />
      ))}
    </div>
  );
}

/** Cards as the list named `label`, the stopped ones folded under it
 * ("Stopped", the list "Stopped terminals") unless `fold` is false (a
 * search: every match in sight); placeholders while `loading`, or `empty`. */
export function ResourceList({
  label,
  entries,
  loading,
  empty,
  emptyAction,
  fold = true,
}: {
  label: 'Apps' | 'Terminals';
  entries: InventoryEntry[];
  loading: boolean;
  empty: ReactNode;
  emptyAction?: ReactNode;
  fold?: boolean;
}) {
  if (entries.length > 0 && !fold) return <ResourceGrid label={label} entries={entries} />;
  if (entries.length > 0) {
    const { live, stopped } = splitStopped(entries);
    return (
      <div className="flex flex-col gap-3">
        {live.length > 0 && <ResourceGrid label={label} entries={live} />}
        <Collapsible fold="stopped" label="Stopped" count={stopped.length}>
          <ResourceGrid label={`Stopped ${label.toLowerCase()}`} entries={stopped} />
        </Collapsible>
      </div>
    );
  }
  if (loading) return <CardsLoading label={label.toLowerCase()} />;
  return <Empty action={emptyAction}>{empty}</Empty>;
}
