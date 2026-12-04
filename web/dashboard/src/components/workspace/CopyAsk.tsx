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
 * The program-copy question over a terminal pane (runtime/program-copy.ts):
 * the dashboard's own element, over the frame's top edge, so no frame can
 * draw, click or answer it. Allow hands the frame the keys first, so the
 * copy that asked can go on.
 *
 * A program can still time a lure: "double-click here" drawn where Allow
 * will appear, the first click (input) making it ask, the second landing on
 * Allow. So the buttons take nothing for ARM_MS after the bar appears, and
 * a click counts only when its press began on that button after that (a
 * press held from before the bar, released on it, does not).
 */

import { useEffect, useRef, useState, useSyncExternalStore, type MouseEvent } from 'react';
import { useLem } from '@/app-context';
import { Button } from '@/components/ui/button';
import type { ProgramCopy } from '@/runtime/program-copy';
import type { ResourceConnection } from '@/runtime/connection';
import type { Tab } from '@/runtime/workspace';

const ARM_MS = 800;

export function CopyAsk({ tab }: { tab: Tab }) {
  const { workspace } = useLem();
  const copy = workspace.copy;
  const conn = tab.conn;
  const asking = useSyncExternalStore(copy.subscribe, () => conn !== null && copy.asking(conn));
  if (!asking || conn === null) return null;
  return <AskBar tab={tab} copy={copy} conn={conn} />;
}

function AskBar({ tab, copy, conn }: { tab: Tab; copy: ProgramCopy; conn: ResourceConnection }) {
  const [armed, setArmed] = useState(false);
  const pressed = useRef<'allow' | 'not-now' | null>(null);
  useEffect(() => {
    const t = setTimeout(() => setArmed(true), ARM_MS);
    return () => clearTimeout(t);
  }, []);
  // A pointer's click (detail > 0) counts only when its press began on this
  // button once armed; a key's (detail 0) once armed.
  const act = (which: 'allow' | 'not-now', run: () => void) => (e: MouseEvent) => {
    const ok = armed && (e.detail === 0 || pressed.current === which);
    pressed.current = null;
    if (ok) run();
  };
  const press = (which: 'allow' | 'not-now') => () => {
    pressed.current = armed ? which : null;
  };
  return (
    <div
      role="group"
      aria-label={`Clipboard: ${tab.label}`}
      className="absolute inset-x-2 top-2 z-10 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-border bg-surface px-3 py-2 text-sm shadow-sm"
      data-testid="copy-ask"
    >
      <p className="min-w-0 flex-1" role="status">
        A program in this terminal wants to copy to your clipboard.{' '}
        <span className="text-muted-foreground">Allow is remembered in this browser.</span>
      </p>
      <span className="flex shrink-0 gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={!armed}
          onPointerDown={press('not-now')}
          onClick={act('not-now', () => copy.notNow(tab.machineId))}
        >
          Not now
        </Button>
        <Button
          size="sm"
          disabled={!armed}
          onPointerDown={press('allow')}
          onClick={act('allow', () => {
            conn.focusFrame();
            copy.allow(tab.machineId);
          })}
        >
          Allow for this machine
        </Button>
      </span>
    </div>
  );
}
