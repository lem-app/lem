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

// The one table (docs/design/admin.md §4.3): headers that sort are buttons
// with aria-sort, one sort at a time; wide tables scroll inside their card;
// numbers right-aligned in tabular figures. Sorting and paging are the
// server's: the table shows the state and asks for the next one.

import { CaretDownIcon, CaretUpIcon, CaretUpDownIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { count } from '../lib/format';

export type Order = 'asc' | 'desc';
export interface Sort {
  key: string;
  order: Order;
}

export interface Column<T> {
  key: string;
  header: ReactNode;
  cell: (row: T) => ReactNode;
  /** The server's sort key; absent when the column does not sort. */
  sort?: string;
  /** The order a first click asks for: desc for times and sizes. */
  firstOrder?: Order;
  align?: 'left' | 'right';
  className?: string;
}

/** The sort a click on a column's header asks for: the other order on the
 * column already sorted, the column's first order on another. */
export function nextSort(current: Sort | null, key: string, firstOrder: Order = 'desc'): Sort {
  if (current !== null && current.key === key)
    return { key, order: current.order === 'asc' ? 'desc' : 'asc' };
  return { key, order: firstOrder };
}

export function ariaSort(
  current: Sort | null,
  key: string | undefined,
): 'ascending' | 'descending' | 'none' | undefined {
  if (key === undefined) return undefined;
  if (current === null || current.key !== key) return 'none';
  return current.order === 'asc' ? 'ascending' : 'descending';
}

export function DataTable<T>({
  columns,
  rows,
  rowKey,
  sort = null,
  onSort,
  empty,
  dim = false,
  caption,
}: {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  sort?: Sort | null;
  onSort?: (s: Sort) => void;
  empty: ReactNode;
  dim?: boolean;
  caption: string;
}) {
  if (rows.length === 0) return <>{empty}</>;
  return (
    // relative: the sr-only labels inside (absolute) scroll with the table
    // instead of widening the page.
    <div className={cn('relative overflow-x-auto transition-opacity', dim && 'opacity-60')}>
      <table className="w-full min-w-max border-collapse text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr className="border-y border-border bg-subtle/70 text-left">
            {columns.map((c) => {
              const as = ariaSort(sort, c.sort);
              const right = c.align === 'right';
              return (
                <th
                  key={c.key}
                  scope="col"
                  aria-sort={as}
                  className={cn(
                    'h-9 px-3 text-xs font-medium whitespace-nowrap text-muted-foreground first:pl-5 last:pr-5',
                    right && 'text-right',
                  )}
                >
                  {c.sort !== undefined && onSort !== undefined ? (
                    <button
                      type="button"
                      className={cn(
                        'inline-flex cursor-pointer items-center gap-1 rounded hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        as !== 'none' && 'text-foreground',
                        right && 'flex-row-reverse',
                      )}
                      onClick={() => {
                        if (c.sort !== undefined) onSort(nextSort(sort, c.sort, c.firstOrder));
                      }}
                    >
                      {c.header}
                      {as === 'ascending' ? (
                        <CaretUpIcon className="size-3" />
                      ) : as === 'descending' ? (
                        <CaretDownIcon className="size-3" />
                      ) : (
                        <CaretUpDownIcon className="size-3 opacity-50" />
                      )}
                    </button>
                  ) : (
                    c.header
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={rowKey(r)} className="border-b border-border last:border-b-0 hover:bg-subtle/50">
              {columns.map((c) => (
                <td
                  key={c.key}
                  className={cn(
                    'h-11 px-3 align-middle whitespace-nowrap first:pl-5 last:pr-5',
                    c.align === 'right' && 'text-right font-mono tabular-nums',
                    c.className,
                  )}
                >
                  {c.cell(r)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** "1-50 of 312": the rows shown, 1-based. */
export function rangeText(offset: number, shown: number, total: number): string {
  if (total === 0 || shown === 0) return `0 of ${count(total)}`;
  return `${count(offset + 1)}-${count(offset + shown)} of ${count(total)}`;
}

export function Pager({
  offset,
  limit,
  shown,
  total,
  onOffset,
}: {
  offset: number;
  limit: number;
  shown: number;
  total: number;
  onOffset: (o: number) => void;
}) {
  if (total <= limit && offset === 0) return null;
  return (
    <nav
      aria-label="Pages"
      className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-5 py-3 text-sm text-muted-foreground"
    >
      <span className="tabular-nums">{rangeText(offset, shown, total)}</span>
      <span className="flex gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={offset === 0}
          onClick={() => onOffset(Math.max(0, offset - limit))}
        >
          Previous
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={offset + shown >= total}
          onClick={() => onOffset(offset + limit)}
        >
          Next
        </Button>
      </span>
    </nav>
  );
}

/** The filters' row above a table. */
export function Filters({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-end gap-3 px-5 pb-4">{children}</div>;
}
