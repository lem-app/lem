// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { ReactNode } from 'react';
import { Skeleton } from '@lem/design-system/react/card';
import { Collapsible } from '@/components/Collapsible';
import { ResourceGrid } from '@/components/ResourceCard';
import type { InventoryEntry } from '@/lib/inventory';
import { splitStopped } from '@/lib/resource-status';
import { Empty } from './Section';

export function CardsLoading({ label, count = 3 }: { label: string; count?: number }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" role="status" aria-label={`Loading ${label}`}>
      {Array.from({ length: count }, (_, i) => (
        <Skeleton key={i} className="h-[118px] rounded-xl" />
      ))}
    </div>
  );
}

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
