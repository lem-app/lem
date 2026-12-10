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
 * The workspace's tab strip: the tabs, `+` (Add to workspace: a picker of
 * the terminals and apps there are), and at the right the rail toggle and
 * the layout button. Below md there is one pane and no rail, and no layout
 * button: the layout stays as wider screens have it.
 */

import {
  AppWindowIcon,
  ArrowSquareOutIcon,
  PlusIcon,
  SidebarSimpleIcon,
  SquareIcon,
  SquareSplitHorizontalIcon,
  SquareSplitVerticalIcon,
  TerminalWindowIcon,
  UsersThreeIcon,
  XIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useEffect, useRef } from 'react';
import { Dot } from '@/components/brand';
import { useDialogs } from '@/components/dialogs/controller';
import { Button } from '@/components/ui/button';
import { TabPresence } from '@/components/sharing/Presence';
import { cn } from '@/lib/utils';
import { nextLayout, type Layout, type Tab } from '@/runtime/workspace';
import { connecting, ELSEWHERE_TEXT, STATUS_TEXT, statusLabel, tone, useConn } from './conn';
import { NotifyToggle } from './NotifyToggle';
import { TabMarks, TabTitle, titleDescription, useTabSignals } from './TabSignals';

export const kindIcon = (tab: Tab): Icon =>
  tab.ref.kind === 'terminal' ? TerminalWindowIcon : AppWindowIcon;

function TabButton({
  tab,
  active,
  onSelect,
  onClose,
}: {
  tab: Tab;
  active: boolean;
  onSelect: () => void;
  onClose: () => void;
}) {
  const s = useConn(tab);
  const sig = useTabSignals(tab, active, s);
  const guest = tab.guest !== undefined;
  // Someone else's terminal: Lem's own mark and tint, whatever its name says.
  const Icon = guest ? UsersThreeIcon : kindIcon(tab);
  return (
    <div
      className={cn(
        'group flex h-9 shrink-0 items-center rounded-lg border text-sm transition-colors',
        guest
          ? active
            ? 'border-sky-400 bg-sky-50 shadow-[0_1px_2px_rgba(12,12,12,0.06)]'
            : 'border-sky-200 bg-sky-50/70 text-secondary-foreground hover:bg-sky-100'
          : active
            ? 'border-input bg-surface shadow-[0_1px_2px_rgba(12,12,12,0.06)]'
            : 'border-transparent text-secondary-foreground hover:bg-muted',
      )}
      data-testid={`tab-${tab.ref.id}`}
      data-guest={guest ? 'true' : undefined}
      data-tab={tab.id}
      data-status={s.status}
      data-path={s.path ?? ''}
    >
      <button
        type="button"
        className="flex h-full max-w-64 items-center gap-2 rounded-l-lg pl-2.5 pr-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onSelect}
        title={`${tab.label} on ${tab.machineAlias}: ${statusLabel(s)}`}
        aria-description={titleDescription(sig.title)}
        data-tab-select={tab.id}
      >
        <Icon
          className={cn('size-4 shrink-0', guest ? 'text-sky-700' : 'text-muted-foreground')}
          aria-hidden="true"
          data-testid={guest ? 'guest-tab-mark' : undefined}
        />
        {guest && <span className="sr-only">Shared with you: </span>}
        <span className={cn('truncate', active && 'font-medium text-foreground')} data-testid="strip-label">
          {tab.label}
        </span>
        <span className="truncate text-xs text-muted-foreground" data-testid="strip-machine">
          {tab.machineAlias}
        </span>
        <TabPresence tab={tab} shown={false} />
        {s.status === 'elsewhere' ? (
          // Open in its own tab: its mark in place of the connection's dot.
          <ArrowSquareOutIcon
            aria-hidden="true"
            className="size-3.5 shrink-0 text-muted-foreground"
            data-testid="tab-elsewhere"
          />
        ) : (
          <Dot tone={tone(s)} pulse={connecting(s)} />
        )}
        <span className="sr-only">
          {s.status === 'elsewhere' ? ELSEWHERE_TEXT : STATUS_TEXT[s.status]}
          {s.path !== null ? `, ${s.path}` : ''}
        </span>
        {s.path === 'relay' && (
          <span
            aria-hidden="true"
            className="font-mono text-[10px] uppercase tracking-wide text-muted-foreground"
          >
            relay
          </span>
        )}
        <TabMarks signals={sig} />
        <TabTitle title={sig.title} />
      </button>
      <button
        type="button"
        aria-label={`Close ${tab.label}`}
        title="Close the tab. What runs in it keeps running."
        className="mr-1 grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onClose}
      >
        <XIcon className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}

const LAYOUT_ICON: Record<Layout, Icon> = {
  single: SquareIcon,
  split: SquareSplitHorizontalIcon,
  stack: SquareSplitVerticalIcon,
};
/** A layout's name, as the layout button says it. */
export const LAYOUT_NAME: Record<Layout, string> = {
  single: 'one pane',
  split: 'side by side',
  stack: 'one above the other',
};
/** The layout button's text: the layout a press goes to. */
const LAYOUT_ACTION: Record<Layout, string> = { single: 'Single pane', split: 'Split', stack: 'Stack' };

/** Scrolls the strip sideways, and only sideways (the page stays where it
 * is), until the tab shows (as the phone's navigation strip does). */
function reveal(strip: HTMLElement, tabId: string): void {
  const el = strip.querySelector(`[data-tab="${tabId}"]`);
  if (!el) return;
  const a = el.getBoundingClientRect();
  const b = strip.getBoundingClientRect();
  if (a.right > b.right) strip.scrollLeft += a.right - b.right;
  else if (a.left < b.left) strip.scrollLeft -= b.left - a.left;
}

export function TabStrip({
  tabs,
  active,
  current,
  layout,
  rail,
  onSelect,
  onClose,
  onLayout,
  onRail,
  className,
}: {
  tabs: Tab[];
  /** Whether a tab is shown in a pane. */
  active: (id: string) => boolean;
  /** The focused pane's tab (on a phone, the one shown): kept in view. */
  current: string | null;
  layout: Layout;
  rail: boolean;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onLayout: (l: Layout) => void;
  onRail: () => void;
  className?: string;
}) {
  const dialogs = useDialogs();
  const next = nextLayout(layout);
  const NextIcon = LAYOUT_ICON[next];
  // The strip scrolls sideways (a phone has room for two or three tabs): the
  // focused tab is kept in view whenever it changes, a tab comes or goes, or
  // the strip changes size.
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = strip.current;
    if (!el || current === null) return;
    reveal(el, current);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => reveal(el, current));
    ro.observe(el);
    return () => ro.disconnect();
  }, [current, tabs.length]);
  return (
    <div className={cn('flex items-center gap-2', className)} data-testid="workspace-tabs">
      <div ref={strip} className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto pb-0.5">
        {tabs.map((t) => (
          <TabButton
            key={t.id}
            tab={t}
            active={active(t.id)}
            onSelect={() => onSelect(t.id)}
            onClose={() => onClose(t.id)}
          />
        ))}
        <Button
          size="icon-sm"
          variant="ghost"
          className="shrink-0"
          aria-label="Add to workspace"
          title="Add a terminal or app to this workspace"
          onClick={() => dialogs.open({ kind: 'add' })}
        >
          <PlusIcon aria-hidden="true" />
        </Button>
      </div>
      <NotifyToggle />
      <Button
        size="sm"
        variant="outline"
        className="max-md:hidden"
        aria-label="Resources"
        aria-pressed={rail}
        title={rail ? 'Hide the resources list' : 'Show the resources list'}
        onClick={onRail}
      >
        <SidebarSimpleIcon aria-hidden="true" />
        <span className="max-lg:hidden">Resources</span>
      </Button>
      {tabs.length > 0 && (
        <Button
          size="sm"
          variant="outline"
          className="max-md:hidden"
          aria-label={`${LAYOUT_ACTION[next]} (layout now: ${LAYOUT_NAME[layout]})`}
          title={`Layout now: ${LAYOUT_NAME[layout]}. Press for ${LAYOUT_NAME[next]}.`}
          data-layout={layout}
          onClick={() => onLayout(next)}
        >
          <NextIcon aria-hidden="true" />
          {LAYOUT_ACTION[next]}
        </Button>
      )}
    </div>
  );
}
