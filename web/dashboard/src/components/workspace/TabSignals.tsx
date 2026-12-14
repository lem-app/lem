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

// The title is text any printed bytes can set: never on a shared terminal, always last, styled
// apart, in <bdi>,
// and the first to give way, so it never passes for the dashboard's words.

import {
  CheckCircleIcon,
  CircleDashedIcon,
  CircleNotchIcon,
  HandIcon,
  XCircleIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useContext, useEffect, useSyncExternalStore } from 'react';
import { LemContext } from '@/app-context';
import { cn } from '@/lib/utils';
import {
  NO_SIGNALS,
  peekSignals,
  signalsOf,
  subscribeAny,
  type ProgramState,
  type Signals,
} from '@/runtime/terminal-signals';
import type { Tab } from '@/runtime/workspace';
import { useConn, type TabSnapshot } from './conn';

export const STATE_WORD: Record<ProgramState, string> = {
  idle: 'Idle',
  working: 'Working',
  blocked: 'Needs you',
  done: 'Done',
  error: 'Failed',
};

export const STATE_ICON: Record<ProgramState, { icon: Icon; className: string }> = {
  idle: { icon: CircleDashedIcon, className: 'text-muted-foreground' },
  working: { icon: CircleNotchIcon, className: 'text-sky-600 motion-safe:animate-spin' },
  blocked: { icon: HandIcon, className: 'text-amber-600' },
  done: { icon: CheckCircleIcon, className: 'text-emerald-600' },
  error: { icon: XCircleIcon, className: 'text-red-600' },
};

const none = () => () => {};

function live(conn: { status: string; viewEnd?: string; revoked?: boolean }): boolean {
  return conn.status === 'open' && conn.viewEnd === undefined && conn.revoked !== true;
}

export function useShownSignals(tab: Tab, conn: TabSnapshot): Signals {
  const store = tab.host !== null && tab.ref.kind === 'terminal' ? signalsOf(tab.host) : null;
  const snap = useSyncExternalStore(store?.subscribe ?? none, () => store?.snapshot ?? NO_SIGNALS);
  const guest = tab.guest !== undefined;
  const isLive = live(conn);
  if (!isLive) return NO_SIGNALS;
  // Someone else's machine: its title is a stranger's text.
  return guest && snap.title !== '' ? { ...snap, title: '' } : snap;
}

const storeOf = (tab: Tab) => (tab.host === null || tab.ref.kind !== 'terminal' ? null : signalsOf(tab.host));

export function useTabSignals(tab: Tab, active: boolean, conn: TabSnapshot): Signals {
  const lem = useContext(LemContext);
  const store = storeOf(tab);
  const userId = lem?.session.user.id ?? null;
  const guest = tab.guest !== undefined;
  const isLive = live(conn);
  useEffect(() => {
    if (store === null) return;
    store.meta =
      userId === null ? null : { userId, tabId: tab.id, label: tab.label, machine: tab.machineAlias, guest };
  }, [store, userId, tab.id, tab.label, tab.machineAlias, guest]);
  useEffect(() => {
    if (store === null) return;
    const look = () => store.setShown(active);
    look();
    document.addEventListener('visibilitychange', look);
    return () => document.removeEventListener('visibilitychange', look);
  }, [store, active]);
  useEffect(() => {
    if (store !== null && !isLive) store.reset();
  }, [store, isLive]);
  // Told by the connection itself, so a bell as it closes or just after it opens is not judged by a
  // render that has not run yet.
  const c = tab.conn;
  useEffect(() => {
    if (store === null) return;
    store.setLive(isLive);
    if (c === null || c === undefined) return;
    return c.subscribe(() => store.setLive(live(c.snapshot)));
  }, [store, isLive, c]);
  return useShownSignals(tab, conn);
}

export function TabSignalKeeper({ tab, active }: { tab: Tab; active: boolean }) {
  useTabSignals(tab, active, useConn(tab));
  return null;
}

const needsYou = (t: Tab): boolean =>
  t.host !== null && t.ref.kind === 'terminal' && peekSignals(t.host)?.snapshot.attention === true;

export function useAttention(groups: readonly (readonly Tab[])[]): boolean[] {
  const marks = useSyncExternalStore(subscribeAny, () =>
    groups.map((g) => (g.some(needsYou) ? '1' : '0')).join(''),
  );
  return groups.map((_, i) => marks[i] === '1');
}

export function AttentionDot({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn('size-2 shrink-0 rounded-full bg-amber-500 ring-2 ring-amber-200', className)}
      data-testid="ws-attention"
    />
  );
}

export const NEEDS_YOU = ', needs you';

export function TabMarks({ signals: s }: { signals: Signals }) {
  const state = s.state === null ? null : STATE_ICON[s.state];
  return (
    <>
      {state !== null && s.state !== null && (
        <span
          className="inline-flex shrink-0"
          data-testid="term-state"
          data-state={s.state}
          title={STATE_WORD[s.state]}
        >
          <state.icon aria-hidden="true" weight="bold" className={cn('size-3.5', state.className)} />
          <span className="sr-only">, {STATE_WORD[s.state]}</span>
        </span>
      )}
      {s.attention && (
        <span className="inline-flex shrink-0" data-testid="term-attention" title="Needs attention">
          <span aria-hidden="true" className="size-2 rounded-full bg-amber-500 ring-2 ring-amber-200" />
          <span className="sr-only">, needs attention</span>
        </span>
      )}
    </>
  );
}

export function TabTitle({ title, className }: { title: string; className?: string }) {
  if (title === '') return null;
  return (
    <span aria-hidden="true" className="min-w-0 grow basis-0 overflow-hidden" data-testid="term-title-box">
      <span
        className={cn(
          'flex w-full min-w-0 items-center border-l border-border pl-2 text-xs italic text-muted-foreground/80',
          className,
        )}
      >
        <span aria-hidden="true" className="shrink-0">
          “
        </span>
        <bdi className="min-w-0 truncate" data-testid="term-title">
          {title}
        </bdi>
        <span aria-hidden="true" className="shrink-0">
          ”
        </span>
      </span>
    </span>
  );
}

export function titleDescription(title: string): string | undefined {
  return title === '' ? undefined : `Program title: ${title}`;
}
