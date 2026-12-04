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

/**
 * A folded part of a list, under the live part: removed machines ("Removed"),
 * stopped terminals and apps ("Stopped"). A button with aria-expanded names
 * it and its count; it is closed until opened, and nothing at all when
 * empty. Whether it is open is this browser's, per user and per fold (every
 * list's "Stopped" opens together), kept as the rail's state is
 * (runtime/persist.ts: removed at sign-out). Where storage is refused, this
 * page remembers it.
 */

import { CaretRightIcon } from '@phosphor-icons/react';
import { useCallback, useId, useSyncExternalStore, type ReactNode } from 'react';
import { useLem } from '@/app-context';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import { type Fold, openKey, pageStorage, readOpen, writeOpen } from '@/runtime/persist';

const memo = new Map<string, boolean>();
const listeners = new Set<() => void>();
const subscribe = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

/** Whether the fold is open, and the function that opens or closes it
 * (every list showing that fold follows). */
export function useOpen(fold: Fold): [boolean, (open: boolean) => void] {
  const user = useLem().session.user.id;
  const key = openKey(user, fold);
  const open = useSyncExternalStore(
    subscribe,
    () => readOpen(pageStorage(), user, fold) ?? memo.get(key) ?? false,
  );
  const set = useCallback(
    (o: boolean) => {
      memo.set(key, o);
      writeOpen(pageStorage(), user, fold, o);
      for (const fn of listeners) fn();
    },
    [user, fold, key],
  );
  return [open, set];
}

export function Collapsible({
  fold,
  label,
  count,
  children,
  className,
}: {
  fold: Fold;
  /** The button's words: "Removed", "Stopped". */
  label: string;
  count: number;
  children: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useOpen(fold);
  const id = useId();
  if (count === 0) return null;
  return (
    <div className={cn('flex flex-col gap-3', className)}>
      <Button
        variant="ghost"
        size="sm"
        className="-ml-3 self-start"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        <CaretRightIcon className={cn('transition-transform', open && 'rotate-90')} aria-hidden="true" />
        {label}
        <Badge variant="muted">{count}</Badge>
      </Button>
      <div id={id} hidden={!open}>
        {children}
      </div>
    </div>
  );
}
