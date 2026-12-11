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
 * Over an app that is connected but has shown nothing yet: after
 * STILL_LOADING_MS (at once when its frame says it failed), "Still loading
 * <label>…" and Reload. Display only, from the frame's `content` word,
 * which the app's script can forge: it shows or hides this, and Reload is
 * the user's click (ResourceConnection.reloadFrame, counted by the reconnect
 * limiter). Used by the Workspace's panes and by an app's own tab. A press
 * within ARM_MS of the hint appearing does nothing: a forged `failed` cannot
 * put Reload under a click the user aimed at the app.
 */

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

/** How long a connected app may show nothing before the hint. */
export const STILL_LOADING_MS = 8_000;

/** How long after the hint appears before Reload takes a press. */
export const ARM_MS = 500;

/** True once `on` has held for `ms` without a break. */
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
  /** Its place in the panes' grid (runtime/layout/place.ts). */
  style?: CSSProperties;
}) {
  const s = useSyncExternalStore(
    (fn) => conn.subscribe(fn),
    () => conn.snapshot,
  );
  const waiting = s.status === 'open' && s.content !== 'loaded';
  const late = useHeld(waiting, STILL_LOADING_MS);
  const shown = waiting && (late || s.content === 'failed');
  // When the hint last appeared (each time again: a flapping word keeps
  // Reload unarmed). Set before the browser paints it, so no press can land
  // on a Reload drawn with the old time.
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
