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
 * The Apps and Terminals pages' body: every app (or terminal) on every
 * active machine as cards, a search field (name and machine) and a machine
 * filter. The stopped ones are folded under "Stopped", except while a
 * search is typed: then every match is shown, stopped or not. A machine
 * whose list cannot be read is named above, never left out silently.
 */

import { MagnifyingGlassIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Alert, Input, Select } from '@/components/ui/card';
import { useInventory, type InventoryEntry } from '@/lib/inventory';
import { navigate } from '@/lib/router';
import { ResourceList } from './ResourceList';
import { Empty } from './Section';
import { Unreadable } from './Unreadable';

/** Every word of `query` is in the entry's name or its machine's alias. */
export function matchesEntry(e: InventoryEntry, query: string): boolean {
  const text = `${e.item.label} ${e.machine.alias}`.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((w) => text.includes(w));
}

export function ResourceBrowser({ kind }: { kind: 'apps' | 'terminals' }) {
  const inv = useInventory();
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState('');
  const all: InventoryEntry[] = kind === 'apps' ? inv.apps : inv.terminals;
  const label = kind === 'apps' ? 'Apps' : 'Terminals';
  // A machine gone from the list filters nothing.
  const machineId = inv.active.some((m) => m.machine_id === chosen) ? chosen : '';
  const q = query.trim();
  const filtering = q !== '' || machineId !== '';
  const shown = all.filter(
    (e) => (machineId === '' || e.machine.machine_id === machineId) && (q === '' || matchesEntry(e, q)),
  );
  const noMachine = inv.machines.state === 'ok' && inv.active.length === 0;
  const clear = () => {
    setQuery('');
    setChosen('');
  };

  return (
    <div className="flex flex-col gap-4">
      {inv.machines.state === 'error' && (
        <Alert variant="destructive">
          <p>{inv.machines.message}</p>
          <Button size="xs" variant="destructive-outline" className="mt-2" onClick={() => void inv.reload()}>
            Try again
          </Button>
        </Alert>
      )}
      <Unreadable />
      {(all.length > 0 || filtering) && (
        <div className="flex flex-col gap-2 sm:flex-row">
          <div className="relative min-w-0 flex-1">
            <MagnifyingGlassIcon
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              type="search"
              aria-label={`Search ${kind}`}
              placeholder={`Search ${kind} by name or machine`}
              className="pl-9"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          {inv.active.length > 1 && (
            <Select
              aria-label="Machine"
              className="sm:w-52"
              value={machineId}
              onChange={(e) => setChosen(e.target.value)}
            >
              <option value="">All machines</option>
              {inv.active.map((m) => (
                <option key={m.machine_id} value={m.machine_id}>
                  {m.alias}
                </option>
              ))}
            </Select>
          )}
        </div>
      )}
      {inv.machines.state === 'error' ? null : noMachine ? (
        <Empty
          action={
            <Button size="sm" variant="outline" onClick={() => navigate('/enroll')}>
              Connect a machine
            </Button>
          }
        >
          No machine yet. {kind === 'apps' ? 'Apps' : 'Terminals'} run on your machines.
        </Empty>
      ) : filtering && all.length > 0 && shown.length === 0 ? (
        <Empty
          action={
            <Button size="sm" variant="ghost" onClick={clear}>
              Clear filters
            </Button>
          }
        >
          No {kind} match.
        </Empty>
      ) : (
        <ResourceList
          label={label}
          entries={shown}
          loading={inv.loading}
          fold={q === ''}
          empty={kind === 'apps' ? 'No apps connected yet.' : 'No terminals yet.'}
        />
      )}
    </div>
  );
}
