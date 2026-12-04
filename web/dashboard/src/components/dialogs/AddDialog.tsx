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
 * Add to workspace (the tab strip's `+`): a terminal or app there already
 * is and that can be opened, picked from the list the rail shows
 * (workspace/ResourceList.tsx), filtered as you type. Choosing one opens it
 * as a tab, or shows its tab. Enter in the field opens the first. Under the
 * list, "New terminal" and "Connect app" lead to their dialogs: on a phone
 * there is no rail to find them in.
 */

import { AppWindowIcon, PlusIcon } from '@phosphor-icons/react';
import { useState, type KeyboardEvent } from 'react';
import type { InventoryItem, MachineSummary } from '@/api/types';
import { useLem } from '@/app-context';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/card';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  emptyText,
  ResourceGroups,
  useOpenIds,
  useResourceGroups,
} from '@/components/workspace/ResourceList';
import { openInWorkspace } from '@/lib/open-resource';
import { useDialogs, type DialogProps } from './controller';

export function AddDialog({ close }: DialogProps<'add'>) {
  const { workspace } = useLem();
  const dialogs = useDialogs();
  const [query, setQuery] = useState('');
  const listing = useResourceGroups(query);
  const { groups, loading, unreadable } = listing;
  const openIds = useOpenIds();

  const choose = (machine: MachineSummary, item: InventoryItem) => {
    close();
    void openInWorkspace(workspace, machine, item);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const first = groups[0];
    const item = first?.items[0];
    if (first !== undefined && item !== undefined) choose(first.machine, item);
  };
  const nothing = groups.length === 0 && !loading;

  return (
    <Dialog open onOpenChange={(o) => !o && close()} className="md:mt-[12vh]">
      <DialogHeader className="pb-2">
        <DialogTitle>Add to workspace</DialogTitle>
        <DialogDescription>Open a terminal or app you already have.</DialogDescription>
      </DialogHeader>
      <div className="px-5 pb-3">
        {/* Not type="search": there Escape only empties the field, and here
            it closes the dialog at once, as in Search. */}
        <Input
          role="searchbox"
          aria-label="Find a terminal or app"
          placeholder="Find a terminal or app"
          autoComplete="off"
          spellCheck={false}
          className="h-10"
          value={query}
          data-autofocus
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
        />
      </div>
      <DialogBody className="max-h-[min(24rem,50dvh)] gap-3 border-t border-border px-3 py-3">
        {nothing && (
          <p className="px-2 py-4 text-center text-sm text-muted-foreground">{emptyText(listing, query)}</p>
        )}
        <ResourceGroups groups={groups} openIds={openIds} onOpen={choose} />
        {unreadable.map((u) => (
          <p key={u.machine.machine_id} className="px-2 text-xs text-muted-foreground">
            {u.machine.alias}: {u.message}
          </p>
        ))}
        {loading && (
          <p role="status" className="px-2 text-xs text-muted-foreground">
            Reading your machines…
          </p>
        )}
      </DialogBody>
      <DialogFooter className="border-t border-border sm:justify-start">
        <Button variant="outline" onClick={() => dialogs.open({ kind: 'terminal' })}>
          <PlusIcon aria-hidden="true" />
          New terminal
        </Button>
        <Button variant="outline" onClick={() => dialogs.open({ kind: 'app' })}>
          <AppWindowIcon aria-hidden="true" />
          Connect app
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
