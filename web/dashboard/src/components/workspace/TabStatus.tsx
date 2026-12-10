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
 * A terminal tab's status (ADR-0015 §10; runtime/terminal-signals.ts): the
 * program's title after the tab's own label, as plain text in a quieter
 * style; the program's state as the dashboard's own icon and word; and a
 * dot while it needs the user (a bell, or blocked, done or failed, while
 * the tab was not being looked at). The tab's label, machine name, guest
 * mark and connection dot stay where they are: a title can say anything,
 * but only in its own place.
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
import { NO_SIGNALS, signalsOf, type ProgramState, type Signals } from '@/runtime/terminal-signals';
import type { Tab } from '@/runtime/workspace';

/** The dashboard's word for each state (ADR-0015 §10). */
export const STATE_WORD: Record<ProgramState, string> = {
  idle: 'Idle',
  working: 'Working',
  blocked: 'Needs you',
  done: 'Done',
  error: 'Failed',
};

const STATE_ICON: Record<ProgramState, { icon: Icon; className: string }> = {
  idle: { icon: CircleDashedIcon, className: 'text-muted-foreground' },
  working: { icon: CircleNotchIcon, className: 'text-sky-600 motion-safe:animate-spin' },
  blocked: { icon: HandIcon, className: 'text-amber-600' },
  done: { icon: CheckCircleIcon, className: 'text-emerald-600' },
  error: { icon: XCircleIcon, className: 'text-red-600' },
};

const none = () => () => {};

/** The tab's signals, kept told whether the user is looking at it. */
export function useTabSignals(tab: Tab, active: boolean): Signals {
  const lem = useContext(LemContext);
  const store = tab.host !== null && tab.ref.kind === 'terminal' ? signalsOf(tab.host) : null;
  const snap = useSyncExternalStore(store?.subscribe ?? none, () => store?.snapshot ?? NO_SIGNALS);
  const userId = lem?.session.user.id ?? null;
  const guest = tab.guest !== undefined;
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
  return snap;
}

export function TabStatus({ tab, active }: { tab: Tab; active: boolean }) {
  const s = useTabSignals(tab, active);
  const state = s.state === null ? null : STATE_ICON[s.state];
  return (
    <>
      {s.title !== '' && (
        <span className="min-w-0 max-w-40 truncate text-xs text-muted-foreground" data-testid="tab-title">
          <span className="sr-only">, title: </span>
          {s.title}
        </span>
      )}
      {state !== null && s.state !== null && (
        <span
          className="inline-flex shrink-0"
          data-testid="tab-state"
          data-state={s.state}
          title={STATE_WORD[s.state]}
        >
          <state.icon aria-hidden="true" weight="bold" className={cn('size-3.5', state.className)} />
          <span className="sr-only">, {STATE_WORD[s.state]}</span>
        </span>
      )}
      {s.attention && (
        <span className="inline-flex shrink-0" data-testid="tab-attention" title="Needs attention">
          <span aria-hidden="true" className="size-2 rounded-full bg-amber-500 ring-2 ring-amber-200" />
          <span className="sr-only">, needs attention</span>
        </span>
      )}
    </>
  );
}
