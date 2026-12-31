// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
import { Input } from '@lem/design-system/react/card';
import { cn } from '@lem/design-system/react/cn';
import { Dialog, DialogBody, DialogHeader, DialogTitle } from '@lem/design-system/react/dialog';
import type { InventoryItem, MachineSummary } from '@/api/types';
import { useLem } from '@/app-context';
import { useSettingsPages } from '@/components/settings/use-pages';
import { STATE_ICON, STATE_WORD } from '@/components/workspace/TabSignals';
import { useInventory } from '@/lib/inventory';
import { machinePath, navigate } from '@/lib/router';
import { settingsPath } from '@/lib/settings-pages';
import { canOpen, openInWorkspace } from '@/lib/open-resource';
import { machineUp, resourceStatus } from '@/lib/resource-status';
import { useOpenSession } from '@/lib/open-session';
import { useSteadyOrder } from '@/lib/session-order';
import { sessionFolder, sessionTitle } from '@/lib/session-text';
import { useSessions, type AgentSession } from '@/runtime/sessions';
import type { DialogProps } from './controller';

type Target =
  | { kind: 'session'; session: AgentSession }
  | { kind: 'resource'; machine: MachineSummary; item: InventoryItem }
  | { kind: 'machine'; machine: MachineSummary }
  | { kind: 'page'; path: string };

interface Entry {
  key: string;
  group: 'Sessions' | 'Terminals' | 'Apps' | 'Machines' | 'Pages';
  icon: Icon;
  iconClass?: string;
  label: string;
  detail: string;
  dim?: boolean;
  text: string;
  target: Target;
}

const PAGES: { label: string; path: string; icon: Icon }[] = [
  { label: 'Home', path: '/', icon: HouseIcon },
  { label: 'Apps', path: '/apps', icon: AppWindowIcon },
  { label: 'Terminals', path: '/terminals', icon: TerminalWindowIcon },
  { label: 'Workspaces', path: '/workspace', icon: LayoutIcon },
  { label: 'Machines', path: '/machines', icon: HardDrivesIcon },
];

const GROUPS: Entry['group'][] = ['Sessions', 'Terminals', 'Apps', 'Machines', 'Pages'];

const NO_SESSIONS: readonly AgentSession[] = [];

// also: found by it, and not shown.
function entry(e: Omit<Entry, 'text'>, also = ''): Entry {
  return { ...e, text: `${e.label} ${e.detail} ${also}`.toLowerCase() };
}

function useEntries(hold: boolean): {
  entries: Entry[];
  loading: boolean;
  machines: number;
  sessions: boolean;
} {
  const inv = useInventory();
  const view = useSessions();
  const sessions = useSteadyOrder(view?.sessions ?? NO_SESSIONS, hold);
  const on = view !== null;
  const { pages } = useSettingsPages();
  return useMemo(() => {
    const out: Entry[] = [];
    for (const session of sessions) {
      const folder = sessionFolder(session);
      const { icon, className } = STATE_ICON[session.state];
      out.push(
        entry(
          {
            key: `s/${session.key}`,
            group: 'Sessions',
            icon,
            iconClass: className,
            label: sessionTitle(session),
            detail: `${session.machine.alias} · ${STATE_WORD[session.state]}`,
            target: { kind: 'session', session },
          },
          folder,
        ),
      );
    }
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
    for (const p of pages)
      out.push(
        entry({
          key: `p${settingsPath(p.id)}`,
          group: 'Pages',
          icon: GearSixIcon,
          label: p.name,
          detail: 'Settings',
          target: { kind: 'page', path: settingsPath(p.id) },
        }),
      );
    return { entries: out, loading: inv.loading, machines: machines.length, sessions: on };
  }, [inv, sessions, on, pages]);
}

export function matches(e: Pick<Entry, 'text'>, query: string): boolean {
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((w) => e.text.includes(w));
}

export function SearchDialog({ close }: DialogProps<'search'>) {
  const { workspace } = useLem();
  const openSession = useOpenSession();
  const [query, setQuery] = useState('');
  // The entry the user moved to, and where it was then: the list changes under it as sessions do.
  const [active, setActive] = useState<{ key: string; at: number } | null>(null);
  const { entries, loading, machines, sessions } = useEntries(active !== null);
  const listId = useId();
  const optionId = useId();
  const listRef = useRef<HTMLDivElement>(null);

  const shown = useMemo(() => entries.filter((e) => matches(e, query.trim())), [entries, query]);
  const found = active === null ? -1 : shown.findIndex((e) => e.key === active.key);
  const index = found >= 0 ? found : Math.min(active?.at ?? 0, shown.length - 1);
  const current = index >= 0 ? shown[index] : undefined;
  const id = (i: number) => `${optionId}-${i}`;

  useEffect(() => {
    if (index < 0) return;
    const el = listRef.current?.ownerDocument.getElementById(`${optionId}-${index}`);
    // jsdom has no scrollIntoView.
    if (el != null && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
  }, [index, optionId]);

  const moveTo = (at: number) => {
    const e = shown[at];
    if (e !== undefined) setActive({ key: e.key, at });
  };

  const activate = (e: Entry) => {
    close();
    const t = e.target;
    if (t.kind === 'session') openSession(t.session);
    else if (t.kind === 'page') navigate(t.path);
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
      moveTo(((index < 0 ? -1 : index) + step + n) % n);
    } else if (e.key === 'Home' && e.ctrlKey) {
      e.preventDefault();
      moveTo(0);
    } else if (e.key === 'End' && e.ctrlKey) {
      e.preventDefault();
      moveTo(Math.max(0, n - 1));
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
          placeholder={sessions ? 'Sessions, apps, terminals' : 'Apps, terminals, machines, pages'}
          autoComplete="off"
          spellCheck={false}
          className="h-10"
          value={query}
          data-autofocus
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(null);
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
                      onMouseMove={() => n !== index && moveTo(n)}
                      onClick={() => activate(e)}
                    >
                      <Icon
                        className={cn('size-4 shrink-0', e.iconClass ?? 'text-muted-foreground')}
                        aria-hidden="true"
                      />
                      <span
                        className={cn(
                          'min-w-0 flex-1 truncate font-medium',
                          e.dim === true && 'text-muted-foreground',
                        )}
                      >
                        {e.group === 'Sessions' ? <bdi>{e.label}</bdi> : e.label}
                      </span>
                      <span className="max-w-[45%] shrink-0 truncate text-xs text-muted-foreground">
                        {e.group === 'Sessions' && <span className="sr-only">, on </span>}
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
