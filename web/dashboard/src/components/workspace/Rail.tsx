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
 * The workspace's rail (md and up): the terminals and apps that can be
 * opened, by machine (ResourceList.tsx); activating one opens it here.
 * Whether the rail is shown is part of the workspace (runtime/workspace.ts),
 * kept with it.
 */

import { PlusIcon } from '@phosphor-icons/react';
import { useLem } from '@/app-context';
import { useDialogs } from '@/components/dialogs/controller';
import { Button } from '@/components/ui/button';
import { openInWorkspace } from '@/lib/open-resource';
import { cn } from '@/lib/utils';
import { emptyText, ResourceGroups, useOpenIds, useResourceGroups } from './ResourceList';

export function Rail({
  actions,
  className,
}: {
  /** Connect app and New terminal; off while the empty workspace offers them. */
  actions: boolean;
  className?: string;
}) {
  const { workspace } = useLem();
  const listing = useResourceGroups();
  const { groups, loading, unreadable } = listing;
  const openIds = useOpenIds();
  const dialogs = useDialogs();
  return (
    <aside
      aria-label="Resources"
      className={cn(
        'flex w-60 shrink-0 flex-col gap-3 overflow-y-auto rounded-xl border border-border bg-surface p-2',
        className,
      )}
    >
      <h2 className="px-2 pt-1 font-mono text-[11px] uppercase tracking-wide text-muted-foreground">
        Resources
      </h2>
      {groups.length === 0 && (
        <p className="px-2 text-sm text-muted-foreground">{loading ? 'Loading…' : emptyText(listing)}</p>
      )}
      <ResourceGroups
        groups={groups}
        openIds={openIds}
        onOpen={(machine, item) => void openInWorkspace(workspace, machine, item)}
      />
      {unreadable.map((u) => (
        <p key={u.machine.machine_id} className="px-2 text-xs text-muted-foreground">
          {u.machine.alias}: {u.message}
        </p>
      ))}
      <div className={cn('mt-auto flex flex-col gap-1 border-t border-border pt-2', !actions && 'hidden')}>
        <Button
          size="sm"
          variant="ghost"
          className="justify-start"
          onClick={() => dialogs.open({ kind: 'app' })}
        >
          <PlusIcon aria-hidden="true" />
          Connect app
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="justify-start"
          onClick={() => dialogs.open({ kind: 'terminal' })}
        >
          <PlusIcon aria-hidden="true" />
          New terminal
        </Button>
      </div>
    </aside>
  );
}
