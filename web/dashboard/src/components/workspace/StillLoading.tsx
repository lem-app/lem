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

// The `content` word is the app's to forge, so this is display only, and Reload stays unarmed for
// ARM_MS:
// a forged `failed` cannot put Reload under a click aimed at the app.

import { CircleNotchIcon } from '@phosphor-icons/react';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { ResourceConnection } from '@/runtime/connection';

export const STILL_LOADING_MS = 8_000;

export const ARM_MS = 500;

function useHeld(on: boolean, ms: number): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!on) {
      setHeld(false);
      return;
    }
    const t = setTimeout(() => setHeld(true), ms);
    return () => clearTimeout(t);
  }, [on, ms]);
  return on && held;
}

export function StillLoading({
  conn,
  label,
  className,
  style,
}: {
  conn: ResourceConnection;
  label: string;
  className?: string;
  style?: CSSProperties;
}) {
  const s = useSyncExternalStore(
    (fn) => conn.subscribe(fn),
    () => conn.snapshot,
  );
  const waiting = s.status === 'open' && s.content !== 'loaded';
  const late = useHeld(waiting, STILL_LOADING_MS);
  const shown = waiting && (late || s.content === 'failed');
  // Reset at every appearance (a flapping word keeps Reload unarmed), before paint, so no press
  // lands on a Reload drawn with the old time.
  const since = useRef(0);
  useLayoutEffect(() => {
    if (shown) since.current = Date.now();
  }, [shown]);
  if (!shown) return null;
  return (
    <div
      className={cn('pointer-events-none flex flex-col items-center gap-2 p-4', className)}
      style={style}
      data-testid="still-loading"
    >
      <p
        role="status"
        className="flex h-fit items-center gap-2 rounded-full border border-border bg-surface/95 px-3.5 py-1.5 text-sm shadow-sm"
      >
        <CircleNotchIcon className="size-4 animate-spin text-muted-foreground" aria-hidden="true" />
        {`Still loading ${label}…`}
      </p>
      <div className="pointer-events-auto">
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            if (Date.now() - since.current < ARM_MS) return;
            void conn.reloadFrame();
          }}
          disabled={s.reconnectsLeft === 0}
        >
          Reload
        </Button>
      </div>
    </div>
  );
}
