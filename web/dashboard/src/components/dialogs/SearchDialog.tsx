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
 * Search (docs/design/dashboard-workspace.md §3; ⌘K / Ctrl+K): every
 * terminal, app and machine in the inventory, and the pages, filtered as
 * you type. A combobox and its listbox: ArrowUp / ArrowDown move, Enter or
 * a click opens. A terminal or app opens in the workspace (one that cannot
 * open, its machine offline among the reasons, goes to its machine's page);
 * a machine or a page is gone to. Those of offline machines come last,
 * dimmed.
 */

import {
  AppWindowIcon,
  GearSixIcon,
  HardDrivesIcon,
  HouseIcon,
  LayoutIcon,
  ProhibitIcon,
  TerminalWindowIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { InventoryItem, MachineSummary } from '@/api/types';
import { useLem } from '@/app-context';
import { Input } from '@/components/ui/card';
import { Dialog, DialogBody, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useInventory } from '@/lib/inventory';
import { machinePath, navigate } from '@/lib/router';
import { cn } from '@/lib/utils';
import { canOpen, openInWorkspace } from '@/lib/open-resource';
import { machineUp, resourceStatus } from '@/lib/resource-status';
import type { DialogProps } from './controller';

type Target =
  | { kind: 'resource'; machine: MachineSummary; item: InventoryItem }
  | { kind: 'machine'; machine: MachineSummary }
  | { kind: 'page'; path: string };

interface Entry {
  key: string;
  group: 'Terminals' | 'Apps' | 'Machines' | 'Pages';
  icon: Icon;
  label: string;
  detail: string;
  /** A resource on a machine that is not up: shown dimmed. */
  dim?: boolean;
  /** What the query is matched against, lower case. */
  text: string;
  target: Target;
}

const PAGES: { label: string; path: string; icon: Icon }[] = [
  { label: 'Home', path: '/', icon: HouseIcon },
  { label: 'Apps', path: '/apps', icon: AppWindowIcon },
  { label: 'Terminals', path: '/terminals', icon: TerminalWindowIcon },
  { label: 'Workspace', path: '/workspace', icon: LayoutIcon },
  { label: 'Machines', path: '/machines', icon: HardDrivesIcon },
  { label: 'Settings & security', path: '/settings', icon: GearSixIcon },
];

const GROUPS: Entry['group'][] = ['Terminals', 'Apps', 'Machines', 'Pages'];

function entry(e: Omit<Entry, 'text'>): Entry {
  return { ...e, text: `${e.label} ${e.detail}`.toLowerCase() };
}

/** Every entry, in group order, for the inventory as it is. */
function useEntries(): { entries: Entry[]; loading: boolean; machines: number } {
  const inv = useInventory();
  return useMemo(() => {
    const out: Entry[] = [];
    for (const { machine, item } of inv.terminals)
      out.push(
        entry({
          key: `t/${machine.machine_id}/${item.ref.id}`,
          group: 'Terminals',
          icon: TerminalWindowIcon,
          label: item.label,
          detail: `${machine.alias} · ${resourceStatus(machine, item).text}`,
          dim: !machineUp(machine),
          target: { kind: 'resource', machine, item },
        }),
      );
    for (const { machine, item } of inv.apps)
      out.push(
        entry({
          key: `a/${machine.machine_id}/${item.ref.id}`,
          group: 'Apps',
          icon: AppWindowIcon,
          label: item.label,
          detail: `${machine.alias} · ${resourceStatus(machine, item).text}`,
          dim: !machineUp(machine),
          target: { kind: 'resource', machine, item },
        }),
      );
    const machines = inv.machines.state === 'ok' ? inv.machines.value : [];
    for (const m of machines)
      out.push(
        entry({
          key: `m/${m.machine_id}`,
          group: 'Machines',
          icon: m.status === 'revoked' ? ProhibitIcon : HardDrivesIcon,
          label: m.alias,
          detail: m.status === 'revoked' ? 'removed' : m.online ? 'online' : 'offline',
          target: { kind: 'machine', machine: m },
        }),
      );
    for (const p of PAGES)
      out.push(
        entry({
          key: `p${p.path}`,
          group: 'Pages',
          icon: p.icon,
          label: p.label,
          detail: 'Page',
          target: { kind: 'page', path: p.path },
        }),
      );
    return { entries: out, loading: inv.loading, machines: machines.length };
  }, [inv]);
}

/** Every word of the query is in the entry's name or detail. */
export function matches(e: Pick<Entry, 'text'>, query: string): boolean {
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((w) => e.text.includes(w));
}

export function SearchDialog({ close }: DialogProps<'search'>) {
  const { workspace } = useLem();
  const { entries, loading, machines } = useEntries();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listId = useId();
  const optionId = useId();
  const listRef = useRef<HTMLDivElement>(null);

  const shown = useMemo(() => entries.filter((e) => matches(e, query.trim())), [entries, query]);
  const index = Math.min(active, shown.length - 1);
  const current = index >= 0 ? shown[index] : undefined;
  const id = (i: number) => `${optionId}-${i}`;

  // The active option stays in view.
  useEffect(() => {
    if (index < 0) return;
    const el = listRef.current?.ownerDocument.getElementById(`${optionId}-${index}`);
    // jsdom has no scrollIntoView.
    if (el != null && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
  }, [index, optionId]);

  const activate = (e: Entry) => {
    close();
    const t = e.target;
    if (t.kind === 'page') navigate(t.path);
    else if (t.kind === 'machine') navigate(machinePath(t.machine.machine_id));
    else if (canOpen(t.machine, t.item)) void openInWorkspace(workspace, t.machine, t.item);
    else navigate(machinePath(t.machine.machine_id));
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const n = shown.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (n === 0) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive(((index < 0 ? -1 : index) + step + n) % n);
    } else if (e.key === 'Home' && e.ctrlKey) {
      e.preventDefault();
      setActive(0);
    } else if (e.key === 'End' && e.ctrlKey) {
      e.preventDefault();
      setActive(Math.max(0, n - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (current !== undefined) activate(current);
    }
  };

  let i = 0;
  return (
    <Dialog open onOpenChange={(o) => !o && close()} className="md:mt-[12vh]">
      <DialogHeader className="pb-2">
        <DialogTitle>Search</DialogTitle>
      </DialogHeader>
      <div className="px-5 pb-3">
        <Input
          role="combobox"
          aria-label="Search"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={current !== undefined ? id(index) : undefined}
          placeholder="Apps, terminals, machines, pages"
          autoComplete="off"
          spellCheck={false}
          className="h-10"
          value={query}
          data-autofocus
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      <DialogBody className="max-h-[min(26rem,60dvh)] gap-0 border-t border-border px-2 py-2 pb-3">
        {machines === 0 && !loading && query.trim() === '' && (
          <p className="px-3 py-2 text-sm text-muted-foreground">
            No terminals, apps or machines yet. Add a machine to start.
          </p>
        )}
        {shown.length === 0 && (
          <p className="px-3 py-6 text-center text-sm text-muted-foreground">
            Nothing matches “{query.trim()}”.
          </p>
        )}
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label="Results"
          className={cn('flex flex-col gap-2', shown.length === 0 && 'hidden')}
        >
          {GROUPS.map((group) => {
            const items = shown.filter((e) => e.group === group);
            if (items.length === 0) return null;
            return (
              <div key={group} role="group" aria-label={group} className="flex flex-col">
                <div
                  role="presentation"
                  className="px-3 pt-1 pb-1 font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground"
                >
                  {group}
                </div>
                {items.map((e) => {
                  const n = i++;
                  const selected = n === index;
                  const Icon = e.icon;
                  return (
                    <div
                      key={e.key}
                      id={id(n)}
                      role="option"
                      aria-selected={selected}
                      className={cn(
                        'flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-sm',
                        selected && 'bg-muted',
                      )}
                      // The focus stays in the field.
                      onMouseDown={(ev) => ev.preventDefault()}
                      onMouseMove={() => n !== index && setActive(n)}
                      onClick={() => activate(e)}
                    >
                      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span
                        className={cn(
                          'min-w-0 flex-1 truncate font-medium',
                          e.dim === true && 'text-muted-foreground',
                        )}
                      >
                        {e.label}
                      </span>
                      <span className="max-w-[45%] shrink-0 truncate text-xs text-muted-foreground">
                        {e.detail}
                      </span>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
        {loading && (
          <p role="status" className="px-3 pt-2 text-xs text-muted-foreground">
            Reading your machines…
          </p>
        )}
      </DialogBody>
    </Dialog>
  );
}
