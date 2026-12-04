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
 */

import { useSyncExternalStore } from 'react';
import { useLem } from '@/app-context';
import { Button } from '@/components/ui/button';
import type { Tab } from '@/runtime/workspace';

export function CopyAsk({ tab }: { tab: Tab }) {
  const { workspace } = useLem();
  const copy = workspace.copy;
  const conn = tab.conn;
  const asking = useSyncExternalStore(copy.subscribe, () => conn !== null && copy.asking(conn));
  if (!asking || conn === null) return null;
  return (
    <div
      role="group"
      aria-label={`Clipboard: ${tab.label}`}
      className="absolute inset-x-2 top-2 z-10 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-border bg-surface px-3 py-2 text-sm shadow-sm"
      data-testid="copy-ask"
    >
      <p className="min-w-0 flex-1" role="status">
        A program in this terminal wants to copy to your clipboard.
      </p>
      <span className="flex shrink-0 gap-2">
        <Button size="sm" variant="outline" onClick={() => copy.notNow(tab.machineId)}>
          Not now
        </Button>
        <Button
          size="sm"
          onClick={() => {
            conn.focusFrame();
            copy.allow(tab.machineId);
          }}
        >
          Allow for this machine
        </Button>
      </span>
    </div>
  );
}
