// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The `content` word is the app's to forge, so this is display only, and Reload stays unarmed for
// ARM_MS:
// a forged `failed` cannot put Reload under a click aimed at the app.

import { CircleNotchIcon } from '@phosphor-icons/react';
import { useLayoutEffect, useRef, useSyncExternalStore, type CSSProperties } from 'react';
import { Button } from '@lem/design-system/react/button';
import { cn } from '@lem/design-system/react/cn';
import { useHeld } from '@/lib/use-held';
import type { ResourceConnection } from '@/runtime/connection';

export const STILL_LOADING_MS = 8_000;

export const ARM_MS = 500;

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
  const stuck = waiting && (late || s.content === 'failed');
  // Reset at every appearance (a flapping word keeps Reload unarmed), before paint, so no press
  // lands on a Reload drawn with the old time.
  const since = useRef(0);
  useLayoutEffect(() => {
    if (stuck) since.current = Date.now();
  }, [stuck]);
  if (!waiting) return null;
  return (
    <div
      className={cn('pointer-events-none flex flex-col items-center gap-2 p-4', className)}
      style={style}
      data-testid={stuck ? 'still-loading' : 'app-loading'}
    >
      <p
        role="status"
        className="flex h-fit items-center gap-2 rounded-full border border-border bg-surface/95 px-3.5 py-1.5 text-sm shadow-sm"
      >
        <CircleNotchIcon className="size-4 animate-spin text-muted-foreground" aria-hidden="true" />
        {stuck ? `Still loading ${label}…` : `Loading ${label}…`}
      </p>
      {stuck && (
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
      )}
    </div>
  );
}
