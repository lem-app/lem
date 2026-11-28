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
 * The workspace: tabs and a simple two-pane split. Every frame stays in one
 * grid container in creation order and is only shown or hidden, never moved:
 * moving an iframe in the DOM reloads it, which would drop its connection.
 * The chrome (names, state, path) is drawn here; nothing comes from a frame.
 */

import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useLem } from '@/app-context';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/card';
import type { ConnSnapshot } from '@/runtime/connection';
import type { Tab } from '@/runtime/workspace';
import { cn } from '@/lib/utils';

function useConn(tab: Tab): ConnSnapshot {
  return useSyncExternalStore(
    (fn) => tab.conn.subscribe(fn),
    () => tab.conn.snapshot,
  );
}

const STATUS_TEXT: Record<ConnSnapshot['status'], string> = {
  loading: 'loading',
  connecting: 'connecting',
  open: 'connected',
  closed: 'closed',
  failed: 'failed',
  identity_failed: 'host identity check failed',
  limited: 'reconnect limit',
  stale: 'reload needed',
};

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
  return (
    <div
      className={cn(
        'flex items-center gap-2 rounded-md border px-2 py-1 text-sm',
        active ? 'border-neutral-900' : 'border-neutral-200',
      )}
      data-testid={`tab-${tab.resource.ref.id}`}
      data-status={s.status}
      data-path={s.path ?? ''}
    >
      <button type="button" className="flex items-center gap-2" onClick={onSelect}>
        <span className="font-medium">{tab.resource.label}</span>
        <span className="text-xs text-neutral-600">{tab.machineAlias}</span>
        <Badge
          variant={
            s.status === 'open'
              ? 'success'
              : s.status === 'connecting' || s.status === 'loading'
                ? 'outline'
                : 'warning'
          }
        >
          {STATUS_TEXT[s.status]}
        </Badge>
        {s.path !== null && <Badge variant="outline">{s.path}</Badge>}
      </button>
      <button
        type="button"
        aria-label={`Close ${tab.resource.label}`}
        className="px-1 text-neutral-500 hover:text-neutral-900"
        onClick={onClose}
      >
        ×
      </button>
    </div>
  );
}

function PaneBar({ tab }: { tab: Tab }) {
  const s = useConn(tab);
  return (
    <div className="flex items-center justify-between gap-2 border-b border-neutral-200 px-2 py-1 text-xs">
      <span>
        {tab.resource.label} on {tab.machineAlias}: {STATUS_TEXT[s.status]}
        {s.path !== null ? `, ${s.path}` : ''}
        {s.transport === 'relay' ? ' (relay only)' : ''}
        {s.detail !== '' ? `. ${s.detail}` : ''}
      </span>
      <span className="flex gap-1">
        <Button
          size="sm"
          variant="outline"
          onClick={() => void tab.conn.reconnect()}
          disabled={s.reconnectsLeft === 0}
        >
          Reconnect ({s.reconnectsLeft})
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() => void tab.conn.reconnect(s.transport === 'relay' ? 'auto' : 'relay')}
          disabled={s.reconnectsLeft === 0}
        >
          {s.transport === 'relay' ? 'Allow direct' : 'Relay only'}
        </Button>
      </span>
    </div>
  );
}

function FrameSlot({ tab, pane }: { tab: Tab; pane: 0 | 1 | null }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el !== null && tab.host.el.parentElement === null) void tab.conn.start(el);
  }, [tab]);
  return (
    <div
      className={cn(
        'row-start-2 flex min-h-0 flex-col',
        pane === null ? 'hidden' : pane === 0 ? 'col-start-1' : 'col-start-2',
      )}
      data-testid={`slot-${tab.resource.ref.id}`}
    >
      <div ref={ref} className="min-h-0 flex-1" />
    </div>
  );
}

export function WorkspaceView({ visible }: { visible: boolean }) {
  const { workspace } = useLem();
  const view = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot);
  const paneOf = (id: string): 0 | 1 | null =>
    view.panes[0] === id ? 0 : view.split && view.panes[1] === id ? 1 : null;
  const bars = [view.panes[0], view.split ? view.panes[1] : null] as const;
  return (
    <section
      className={cn('flex h-[calc(100vh-8rem)] flex-col gap-2', visible ? '' : 'hidden')}
      aria-label="Workspace"
    >
      <div className="flex flex-wrap items-center gap-2">
        {view.tabs.length === 0 && (
          <p className="text-sm text-neutral-600">Nothing open. Open a terminal or an app from a machine.</p>
        )}
        {view.tabs.map((t) => (
          <TabButton
            key={t.id}
            tab={t}
            active={paneOf(t.id) !== null}
            onSelect={() => workspace.show(t.id)}
            onClose={() => workspace.close(t.id)}
          />
        ))}
        {view.tabs.length > 0 && (
          <Button size="sm" variant="outline" className="ml-auto" onClick={() => workspace.toggleSplit()}>
            {view.split ? 'Single pane' : 'Split'}
          </Button>
        )}
      </div>
      <div
        className={cn(
          'grid min-h-0 flex-1 grid-rows-[auto_1fr] gap-x-2',
          view.split ? 'grid-cols-2' : 'grid-cols-1',
        )}
      >
        {bars.map((id, i) => {
          const tab = view.tabs.find((t) => t.id === id);
          return (
            <div
              key={`bar-${i}`}
              className={cn(
                'row-start-1 rounded-t-md border border-b-0',
                i === 0 ? 'col-start-1' : 'col-start-2',
                view.split && view.focus === i ? 'border-neutral-900' : 'border-neutral-200',
                i === 1 && !view.split ? 'hidden' : '',
              )}
            >
              {view.split && (
                <button
                  type="button"
                  className="w-full px-2 pt-1 text-left text-xs font-medium focus-visible:outline-2"
                  aria-pressed={view.focus === i}
                  onClick={() => workspace.setFocus(i === 0 ? 0 : 1)}
                >
                  {i === 0 ? 'Left pane' : 'Right pane'}
                  {view.focus === i ? ' (tabs open here)' : ': choose to open tabs here'}
                </button>
              )}
              {tab ? (
                <PaneBar tab={tab} />
              ) : (
                <p className="px-2 py-1 text-xs text-neutral-600">Empty pane: choose a tab.</p>
              )}
            </div>
          );
        })}
        {view.tabs.map((t) => (
          <FrameSlot key={t.id} tab={t} pane={paneOf(t.id)} />
        ))}
      </div>
    </section>
  );
}
