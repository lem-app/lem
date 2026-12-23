// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { ChatCircleIcon, MagnifyingGlassIcon, PlusIcon, TerminalWindowIcon } from '@phosphor-icons/react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useLem } from '@/app-context';
import { Eyebrow } from '@/components/brand';
import { Empty, Section } from '@/components/pages/Section';
import { useDialogs } from '@/components/dialogs/controller';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/card';
import { MenuButton } from '@/components/ui/menu';
import { STATE_ICON, STATE_WORD } from '@/components/workspace/TabSignals';
import { useInventory } from '@/lib/inventory';
import { useOpenSession } from '@/lib/open-session';
import { navigate, useRoute } from '@/lib/router';
import { firstRows, useSteadyOrder } from '@/lib/session-order';
import { sessionAge, sessionFolder, sessionNotes, sessionTitle } from '@/lib/session-text';
import { cn } from '@/lib/utils';
import { useSessions, type AgentSession, type SessionState } from '@/runtime/sessions';

const HOME_ROWS = 8;
const SIDEBAR_ROWS = 6;
const TICK_MS = 30_000;
const NO_ROWS: readonly AgentSession[] = [];

function useHeldRows(sessions: readonly AgentSession[]) {
  const [over, setOver] = useState(false);
  return {
    rows: useSteadyOrder(sessions, over),
    hold: { onPointerEnter: () => setOver(true), onPointerLeave: () => setOver(false) },
  };
}

function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(t);
  }, []);
  return now;
}

function StateIcon({ state }: { state: SessionState }) {
  const { icon: Icon, className } = STATE_ICON[state];
  return <Icon className={cn('size-4 shrink-0', className)} aria-hidden="true" />;
}

// Read aloud, a row is one sentence: a title that ends in another machine's name must not pass for
// the machine it runs on.
function OnMachine({ s }: { s: AgentSession }) {
  return (
    <>
      <span className="sr-only">, on </span>
      {s.machine.alias}
    </>
  );
}

function HomeRow({ s, now }: { s: AgentSession; now: number }) {
  const open = useOpenSession();
  const folder = sessionFolder(s);
  const blocked = s.state === 'blocked';
  return (
    <button
      type="button"
      className="flex w-full min-w-0 items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      onClick={() => open(s)}
    >
      <StateIcon state={s.state} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 lg:flex-row lg:items-center lg:gap-4">
        <bdi className="truncate text-sm font-medium lg:min-w-0 lg:flex-[3]">{sessionTitle(s)}</bdi>
        <span className="flex min-w-0 text-xs text-muted-foreground lg:flex-[2] lg:text-sm">
          <span className={cn('truncate', folder !== '' && 'max-w-[60%] shrink-0')}>
            <OnMachine s={s} />
          </span>
          {folder !== '' && (
            <>
              <span className="shrink-0 whitespace-pre"> · </span>
              <bdi className="min-w-0 truncate">{folder}</bdi>
            </>
          )}
        </span>
      </span>{' '}
      {/* A phone has room for one of the two: that it needs you, else since when. */}
      <span
        className={cn(
          'shrink-0 text-right text-sm sm:w-20',
          blocked ? 'font-medium' : 'text-muted-foreground max-sm:sr-only',
        )}
      >
        {STATE_WORD[s.state]}
      </span>{' '}
      <span
        className={cn(
          'shrink-0 text-right text-sm whitespace-nowrap text-muted-foreground tabular-nums sm:w-14',
          blocked && 'max-sm:sr-only',
        )}
      >
        {sessionAge(s.since, now)}
      </span>
    </button>
  );
}

function Notes({ notes }: { notes: readonly string[] }) {
  if (notes.length === 0) return null;
  return (
    <ul aria-label="Not listed" className="flex flex-col gap-1 px-4 text-xs text-muted-foreground">
      {notes.map((n) => (
        <li key={n} className="[overflow-wrap:anywhere]">
          {n}
        </li>
      ))}
    </ul>
  );
}

export function HomeSessions() {
  const dialogs = useDialogs();
  const view = useSessions();
  const inventory = useInventory();
  const now = useNow();
  const [all, setAll] = useState(false);
  const { rows, hold } = useHeldRows(view?.sessions ?? NO_ROWS);
  if (view === null) return null;
  const reading = inventory.machines.state === 'loading';
  if (view.machines.length === 0 && !reading) return null;
  const shown = all ? rows : firstRows(rows, HOME_ROWS);
  const notes = sessionNotes(view.machines);
  const listed = view.machines.some(({ is }) => is.state === 'listed');
  return (
    <Section
      title="Sessions"
      action={
        view.machines.length > 0 && (
          <Button size="sm" variant="outline" onClick={() => dialogs.open({ kind: 'session' })}>
            <PlusIcon aria-hidden="true" />
            New session
          </Button>
        )
      }
    >
      {rows.length > 0 ? (
        <>
          <ul
            aria-label="Sessions"
            className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface shadow-[0_1px_2px_rgba(12,12,12,0.04)]"
            {...hold}
          >
            {shown.map((s) => (
              <li key={s.key}>
                <HomeRow s={s} now={now} />
              </li>
            ))}
          </ul>
          {shown.length < rows.length && (
            <Button size="sm" variant="ghost" className="self-start" onClick={() => setAll(true)}>
              Show all {rows.length}
            </Button>
          )}
          <Notes notes={notes} />
        </>
      ) : reading || !view.settled ? (
        <div role="status" aria-label="Loading sessions">
          <Skeleton className="h-[58px] rounded-xl" />
        </div>
      ) : listed ? (
        <>
          <Empty>No sessions running.</Empty>
          <Notes notes={notes} />
        </>
      ) : (
        <Empty>
          {notes.map((n) => (
            <span key={n} className="block [overflow-wrap:anywhere]">
              {n}
            </span>
          ))}
        </Empty>
      )}
    </Section>
  );
}

function SidebarRow({ s, current }: { s: AgentSession; current: boolean }) {
  const open = useOpenSession();
  return (
    <button
      type="button"
      aria-current={current ? 'true' : undefined}
      className={cn(
        'flex w-full min-w-0 items-start gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-secondary-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        current && 'bg-muted text-foreground',
      )}
      onClick={() => open(s)}
    >
      <span className="flex h-5 items-center">
        <StateIcon state={s.state} />
        <span className="sr-only">{STATE_WORD[s.state]}: </span>
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <bdi className="truncate text-sm font-medium">{sessionTitle(s)}</bdi>
        <span className="truncate text-xs text-muted-foreground">
          <OnMachine s={s} />
        </span>
      </span>
    </button>
  );
}

function SidebarPlus() {
  const dialogs = useDialogs();
  return (
    <MenuButton
      size="icon-sm"
      variant="ghost"
      className="size-7"
      aria-label="New"
      title="New"
      menuLabel="New"
      items={[
        {
          label: 'New session',
          icon: <ChatCircleIcon aria-hidden="true" />,
          onSelect: () => dialogs.open({ kind: 'session' }),
        },
        {
          label: 'New terminal',
          icon: <TerminalWindowIcon aria-hidden="true" />,
          onSelect: () => dialogs.open({ kind: 'terminal' }),
        },
        {
          label: 'Open something else…',
          icon: <MagnifyingGlassIcon aria-hidden="true" />,
          onSelect: () => dialogs.open({ kind: 'search' }),
        },
      ]}
    >
      <PlusIcon aria-hidden="true" />
    </MenuButton>
  );
}

export function SidebarSessions() {
  const { workspace } = useLem();
  const view = useSessions();
  const onView = useRoute().name === 'workspace';
  const { tabs, tiles } = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot);
  const { rows, hold } = useHeldRows(view?.sessions ?? NO_ROWS);
  if (view === null || view.machines.length === 0) return null;
  const selected = onView ? tabs.find((t) => t.id === tiles?.selected) : undefined;
  const shown = firstRows(rows, SIDEBAR_ROWS);
  return (
    <>
      <div className="flex items-center justify-between pt-3.5">
        <Eyebrow className="px-2.5">Sessions</Eyebrow>
        <SidebarPlus />
      </div>
      {shown.length > 0 && (
        <ul aria-label="Sessions" className="flex flex-col gap-0.5" {...hold}>
          {shown.map((s) => (
            <li key={s.key}>
              <SidebarRow
                s={s}
                current={
                  selected !== undefined &&
                  selected.guest === undefined &&
                  selected.machineId === s.machine.machine_id &&
                  selected.ref.id === s.terminal.ref.id
                }
              />
            </li>
          ))}
        </ul>
      )}
      {shown.length < rows.length && (
        <Button size="sm" variant="ghost" className="self-start px-2.5" onClick={() => navigate('/')}>
          All {rows.length} sessions
        </Button>
      )}
    </>
  );
}
