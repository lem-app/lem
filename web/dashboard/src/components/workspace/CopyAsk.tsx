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
 * A program can still time a lure: "double-click here", or "keep clicking
 * here", drawn where Allow will appear, a click (input) making it ask, a
 * later one landing on Allow. So the buttons take nothing until ARM_MS
 * after the later of the bar appearing and the last press: any press in
 * the dashboard (one on the bar, where such a lure's clicks land once it is
 * up) or focus going into a frame (a press in a pane). A click counts only
 * when its press began on that button while armed (a press held from
 * before, released on it, does not); a key's, while armed.
 */

import { useEffect, useRef, useState, useSyncExternalStore, type MouseEvent } from 'react';
import { useLem } from '@/app-context';
import { Button } from '@/components/ui/button';
import type { ProgramCopy } from '@/runtime/program-copy';
import type { ResourceConnection } from '@/runtime/connection';
import type { Tab } from '@/runtime/workspace';

const ARM_MS = 800;

type Which = 'allow' | 'not-now';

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
  // The same, for the listeners (no render between a press and its click).
  const armedNow = useRef(false);
  const pressed = useRef<Which | null>(null);
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let timer = 0;
    const wait = () => {
      armedNow.current = false;
      setArmed(false);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        armedNow.current = true;
        setArmed(true);
      }, ARM_MS);
    };
    // Which button a press began on, if the bar was armed as it began.
    const record = (e: PointerEvent) => {
      const b = e.target instanceof Element ? e.target.closest('[data-copy-ask]') : null;
      const which = b !== null && bar.current?.contains(b) === true ? b.getAttribute('data-copy-ask') : null;
      pressed.current = armedNow.current && (which === 'allow' || which === 'not-now') ? which : null;
    };
    wait();
    // In this order: a press is judged, then the wait starts again.
    document.addEventListener('pointerdown', record, true);
    document.addEventListener('pointerdown', wait, true);
    window.addEventListener('blur', wait);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('pointerdown', record, true);
      document.removeEventListener('pointerdown', wait, true);
      window.removeEventListener('blur', wait);
    };
  }, []);
  const act = (which: Which, run: () => void) => (e: MouseEvent) => {
    const ok = e.detail === 0 ? armedNow.current : pressed.current === which;
    pressed.current = null;
    if (ok) run();
  };
  return (
    <div
      ref={bar}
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
          aria-disabled={!armed}
          data-copy-ask="not-now"
          onClick={act('not-now', () => copy.notNow(tab.machineId))}
        >
          Not now
        </Button>
        <Button
          size="sm"
          aria-disabled={!armed}
          data-copy-ask="allow"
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
