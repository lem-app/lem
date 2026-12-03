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

/** Under the panes: the focused pane's connection in words (a button: the
 * connection dialog), and that closing a tab stops nothing. */

import { Dot } from '@/components/brand';
import { useDialogs } from '@/components/dialogs/controller';
import { cn } from '@/lib/utils';
import type { Tab } from '@/runtime/workspace';
import { connecting, connWords, tone, useConn } from './conn';

function FocusedConn({ tab }: { tab: Tab }) {
  const s = useConn(tab);
  const dialogs = useDialogs();
  return (
    <button
      type="button"
      className="flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      title="Connection details"
      onClick={() => dialogs.open({ kind: 'connection', tabId: tab.id })}
    >
      <Dot tone={tone(s)} pulse={connecting(s)} />
      <span className="truncate">
        {tab.resource.label} on {tab.machineAlias}: {connWords(s)}
        {s.detail !== '' && ` · ${s.detail}`}
      </span>
    </button>
  );
}

export function StatusBar({ tab, className }: { tab: Tab | undefined; className?: string }) {
  return (
    <div
      className={cn('flex min-w-0 shrink-0 items-center gap-3 px-1 text-xs text-muted-foreground', className)}
      data-testid="workbench-status"
    >
      {tab !== undefined ? (
        <FocusedConn key={tab.id} tab={tab} />
      ) : (
        <span className="px-1.5 py-0.5">No tab in this pane.</span>
      )}
      <span className="ml-auto shrink-0 max-sm:hidden">Closing a tab does not stop what runs in it.</span>
    </div>
  );
}
