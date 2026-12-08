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
 * copy that asked can go on. A tab shell asks the same question in its bar
 * (ADR-0014 §9), with its own words: there Allow holds for that tab only.
 *
 * A program can still time a lure: "double-click here", or "keep clicking
 * here", drawn where Allow will appear, a click (input) making it ask, a
 * later one landing on Allow. So the buttons are armed (lib/arming.ts, the
 * one rule for every armed button): they take nothing until ARM_MS after
 * the later of the bar appearing, the page shown and focused, and the last
 * press (a pointer press or a key in the page, or focus going into a
 * frame), and a click counts only when its press began on that button while
 * armed.
 */

import { useSyncExternalStore } from 'react';
import { useLem } from '@/app-context';
import { Button } from '@/components/ui/button';
import { useArming } from '@/lib/arming';
import { cn } from '@/lib/utils';
import type { ProgramCopy } from '@/runtime/program-copy';
import type { ResourceConnection } from '@/runtime/connection';
import type { Tab } from '@/runtime/workspace';

export function CopyAsk({ tab }: { tab: Tab }) {
  const { workspace } = useLem();
  return <CopyQuestion copy={workspace.copy} conn={tab.conn} machineId={tab.machineId} label={tab.label} />;
}

export interface CopyWords {
  question: string;
  note: string;
  allow: string;
}

const WORKSPACE_WORDS: CopyWords = {
  question: 'A program in this terminal wants to copy to your clipboard.',
  note: 'Allow is remembered in this browser.',
  allow: 'Allow for this machine',
};

/** The question while the connection asks; nothing otherwise. */
export function CopyQuestion({
  copy,
  conn,
  machineId,
  label,
  words = WORKSPACE_WORDS,
  className,
}: {
  copy: ProgramCopy;
  conn: ResourceConnection | null;
  machineId: string;
  label: string;
  words?: CopyWords;
  className?: string;
}) {
  const asking = useSyncExternalStore(copy.subscribe, () => conn !== null && copy.asking(conn));
  if (!asking || conn === null) return null;
  return (
    <AskBar copy={copy} conn={conn} machineId={machineId} label={label} words={words} className={className} />
  );
}

function AskBar({
  copy,
  conn,
  machineId,
  label,
  words,
  className,
}: {
  copy: ProgramCopy;
  conn: ResourceConnection;
  machineId: string;
  label: string;
  words: CopyWords;
  className?: string;
}) {
  const { armed, guard, say } = useArming();
  return (
    <div
      role="group"
      aria-label={`Clipboard: ${label}`}
      className={cn(
        'absolute inset-x-2 top-2 z-10 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-border bg-surface px-3 py-2 text-sm shadow-sm',
        className,
      )}
      data-testid="copy-ask"
    >
      <p className="min-w-0 flex-1" role="status">
        {words.question} <span className="text-muted-foreground">{words.note}</span>
      </p>
      <span className="flex shrink-0 gap-2">
        <Button
          size="sm"
          variant="outline"
          aria-disabled={!armed}
          data-arm="copy-not-now"
          onClick={guard('copy-not-now', () => copy.notNow(machineId))}
        >
          {say('copy-not-now', 'Not now')}
        </Button>
        <Button
          size="sm"
          aria-disabled={!armed}
          data-arm="copy-allow"
          onClick={guard('copy-allow', () => {
            conn.focusFrame();
            copy.allow(machineId);
          })}
        >
          {say('copy-allow', words.allow)}
        </Button>
      </span>
    </div>
  );
}
