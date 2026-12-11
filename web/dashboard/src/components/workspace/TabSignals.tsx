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
 * A terminal tab's signals (ADR-0015 §10, accepted 2026-12-10;
 * runtime/terminal-signals.ts): the program's state as the dashboard's own
 * icon and word, a dot while it needs the user (a bell, or blocked, done or
 * failed, while the tab was not being looked at), and the program's title.
 * With LEM_PANES off they are on the tab strip's tab (TabStrip.tsx); with it
 * on, on the pane's header (PaneHeader.tsx), and a workspace holding a
 * terminal that needs the user has the dot in the workspace list
 * (WorkspaceList.tsx).
 *
 * The title is text any printed bytes can set, so it never passes for the
 * dashboard's own words: it is shown only on a tab or pane of the user's own
 * machine (never a terminal shared with them); it comes last, after the
 * label, the machine name and every mark; in a style of its own (italic,
 * quieter, in the dashboard's quotation marks, behind a rule); in <bdi>;
 * and it gives way first: it takes only the room left once the label and
 * machine name have theirs, so it is cut to nothing before either loses a
 * character. It is not part of the button's name (a description).
 *
 * All of it only while the tab's connection is open: a reload, the
 * connection leaving open, a view's end or a share's access ending clears it.
 */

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

/** The dashboard's word for each state (ADR-0015 §10). */
export const STATE_WORD: Record<ProgramState, string> = {
  idle: 'Idle',
  working: 'Working',
  blocked: 'Needs you',
  done: 'Done',
  error: 'Failed',
};

/** The dashboard's mark for each state (here, and the Activity dialog's rows). */
export const STATE_ICON: Record<ProgramState, { icon: Icon; className: string }> = {
  idle: { icon: CircleDashedIcon, className: 'text-muted-foreground' },
  working: { icon: CircleNotchIcon, className: 'text-sky-600 motion-safe:animate-spin' },
  blocked: { icon: HandIcon, className: 'text-amber-600' },
  done: { icon: CheckCircleIcon, className: 'text-emerald-600' },
  error: { icon: XCircleIcon, className: 'text-red-600' },
};

const none = () => () => {};

/** Whether what the tab's frame says stands: its connection open, its view
 * not ended, its access not revoked. */
function live(conn: { status: string; viewEnd?: string; revoked?: boolean }): boolean {
  return conn.status === 'open' && conn.viewEnd === undefined && conn.revoked !== true;
}

/** The tab's signals as shown: nothing while its connection is not open,
 * and no title on a shared terminal. Reads only: useTabSignals keeps the
 * store told. */
export function useShownSignals(tab: Tab, conn: TabSnapshot): Signals {
  const store = tab.host !== null && tab.ref.kind === 'terminal' ? signalsOf(tab.host) : null;
  const snap = useSyncExternalStore(store?.subscribe ?? none, () => store?.snapshot ?? NO_SIGNALS);
  const guest = tab.guest !== undefined;
  const isLive = live(conn);
  if (!isLive) return NO_SIGNALS;
  // Someone else's machine: its title is a stranger's text, never in the
  // guest's chrome. Its state and bell show as the dashboard's own words.
  return guest && snap.title !== '' ? { ...snap, title: '' } : snap;
}

/** The store a terminal tab's frame has (none for an app's, or before its frame). */
const storeOf = (tab: Tab) => (tab.host === null || tab.ref.kind !== 'terminal' ? null : signalsOf(tab.host));

/** The tab's signals, kept told whether the user is looking at it; nothing
 * while its connection is not open, and no title on a shared terminal. One
 * caller per tab, for every tab, shown or not: the tab strip's tab, or with
 * LEM_PANES on a TabSignalKeeper. */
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
  // Whether a bell or a state is taken: told at once by the connection
  // itself, so one that comes as it closes, or just after it opens, is never
  // judged by a render that has not run yet.
  const c = tab.conn;
  useEffect(() => {
    if (store === null) return;
    store.setLive(isLive);
    if (c === null || c === undefined) return;
    return c.subscribe(() => store.setLive(live(c.snapshot)));
  }, [store, isLive, c]);
  return useShownSignals(tab, conn);
}

/** LEM_PANES on: a tab's signals kept told for it, shown in a pane or not
 * (a pane's header is drawn only while its pane is). Draws nothing. */
export function TabSignalKeeper({ tab, active }: { tab: Tab; active: boolean }) {
  useTabSignals(tab, active, useConn(tab));
  return null;
}

const needsYou = (t: Tab): boolean =>
  t.host !== null && t.ref.kind === 'terminal' && peekSignals(t.host)?.snapshot.attention === true;

/** For each group of tabs (a workspace's, a pane chip's), whether any of its
 * terminals needs the user (its attention dot): the workspace list's entries
 * and the phone's pane chips. */
export function useAttention(groups: readonly (readonly Tab[])[]): boolean[] {
  const marks = useSyncExternalStore(subscribeAny, () =>
    groups.map((g) => (g.some(needsYou) ? '1' : '0')).join(''),
  );
  return groups.map((_, i) => marks[i] === '1');
}

/** The attention dot beside a workspace's entry or a pane's chip: the
 * dashboard's own mark; the words are in the entry's or chip's name. */
export function AttentionDot({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn('size-2 shrink-0 rounded-full bg-amber-500 ring-2 ring-amber-200', className)}
      data-testid="ws-attention"
    />
  );
}

/** The words a workspace's entry or a pane's chip adds to its name. */
export const NEEDS_YOU = ', needs you';

/** The program's state and the attention dot: the dashboard's own marks. */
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

/** The program's title, last in the tab, in the room left over. Hidden from
 * the button's name: the button describes it (titleDescription). */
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

/** The tab's (or pane name's) button's description while a title shows. */
export function titleDescription(title: string): string | undefined {
  return title === '' ? undefined : `Program title: ${title}`;
}
