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
 * A pane's state card is drawn over its frame, in the same grid cell, so the
 * frame never moves for it either.
 *
 * Full screen (docs/adr/0003-implementation-notes.md §G): one tab fills the
 * viewport, with no dashboard chrome but a small exit button, and where the
 * browser offers element fullscreen the workspace element goes fullscreen
 * too. Only the dashboard starts or ends it: no frame message can.
 */

import {
  AppWindow,
  Columns2,
  LoaderCircle,
  Maximize2,
  Minimize2,
  RotateCw,
  Server,
  ShieldAlert,
  Square,
  SquareTerminal,
  Unplug,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useLem } from '@/app-context';
import { Dot, type Tone } from '@/components/brand';
import { Button } from '@/components/ui/button';
import type { ConnSnapshot } from '@/runtime/connection';
import { FullscreenLayer, keyboardLockOf } from '@/runtime/fullscreen';
import { useKeyboardViewport } from '@/lib/viewport';
import type { Tab } from '@/runtime/workspace';
import { navigate } from '@/lib/router';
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

function tone(s: ConnSnapshot): Tone {
  switch (s.status) {
    case 'open':
      return 'green';
    case 'loading':
    case 'connecting':
      return 'amber';
    case 'closed':
      return 'grey';
    default:
      return 'red';
  }
}

/** The state as a short phrase: "Connected · direct", "Connecting…". */
function statusLabel(s: ConnSnapshot): string {
  if (s.status === 'open') {
    if (s.path === null) return 'Connected';
    return `Connected · ${s.path === 'relay' ? (s.transport === 'relay' ? 'relay only' : 'relayed') : 'direct'}`;
  }
  if (s.status === 'loading' || s.status === 'connecting') return 'Connecting…';
  if (s.status === 'failed') return "Couldn't connect";
  if (s.status === 'closed') return 'Disconnected';
  if (s.status === 'identity_failed') return 'Host identity check failed';
  if (s.status === 'limited') return 'Reconnect limit reached';
  return 'Reload needed';
}

const kindIcon = (tab: Tab): LucideIcon =>
  tab.resource.ref.kind === 'terminal' ? SquareTerminal : AppWindow;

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
  const Icon = kindIcon(tab);
  const connecting = s.status === 'loading' || s.status === 'connecting';
  return (
    <div
      className={cn(
        'group flex h-9 shrink-0 items-center rounded-lg border text-sm transition-colors',
        active
          ? 'border-input bg-surface shadow-[0_1px_2px_rgba(12,12,12,0.06)]'
          : 'border-transparent text-secondary-foreground hover:bg-muted',
      )}
      data-testid={`tab-${tab.resource.ref.id}`}
      data-status={s.status}
      data-path={s.path ?? ''}
    >
      <button
        type="button"
        className="flex h-full max-w-64 items-center gap-2 rounded-l-lg pl-2.5 pr-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onSelect}
        title={`${tab.resource.label} on ${tab.machineAlias}: ${statusLabel(s)}`}
      >
        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className={cn('truncate', active && 'font-medium text-foreground')}>{tab.resource.label}</span>
        <span className="truncate text-xs text-muted-foreground">{tab.machineAlias}</span>
        <Dot tone={tone(s)} pulse={connecting} />
        <span className="sr-only">
          {STATUS_TEXT[s.status]}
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
      </button>
      <button
        type="button"
        aria-label={`Close ${tab.resource.label}`}
        className="mr-1 grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onClose}
      >
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}

const chipTone: Record<Tone, string> = {
  green: 'border-green-200 bg-green-50 text-green-800',
  amber: 'border-amber-200 bg-amber-50 text-amber-800',
  red: 'border-red-200 bg-red-50 text-red-700',
  grey: 'border-border bg-subtle text-secondary-foreground',
};

function PaneBar({ tab, onFull }: { tab: Tab; onFull: () => void }) {
  const s = useConn(tab);
  const Icon = kindIcon(tab);
  const t = tone(s);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border px-3 py-1.5 text-xs">
      <span className="flex min-w-0 items-center gap-2">
        <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="truncate">
          <span className="font-medium">{tab.resource.label}</span>
          <span className="text-muted-foreground"> on {tab.machineAlias}</span>
        </span>
      </span>
      <span
        className={cn(
          'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 font-medium',
          chipTone[t],
        )}
      >
        <Dot tone={t} pulse={s.status === 'loading' || s.status === 'connecting'} />
        {statusLabel(s)}
      </span>
      {s.detail !== '' && (
        <span className="min-w-0 flex-1 truncate text-muted-foreground" title={s.detail}>
          {s.detail}
        </span>
      )}
      <span className="ml-auto flex shrink-0 gap-1">
        <Button
          size="xs"
          variant="ghost"
          onClick={onFull}
          aria-label={`Full screen: ${tab.resource.label}`}
          title="Full screen: this pane fills the screen. Exit with the button at its top right."
        >
          <Maximize2 aria-hidden="true" />
          <span className="max-sm:hidden">Full screen</span>
        </Button>
        <Button
          size="xs"
          variant="ghost"
          onClick={() => void tab.conn.reconnect()}
          disabled={s.reconnectsLeft === 0}
          title={`Connect again (${s.reconnectsLeft} left for now)`}
        >
          <RotateCw aria-hidden="true" />
          Reconnect ({s.reconnectsLeft})
        </Button>
        <Button
          size="xs"
          variant="outline"
          onClick={() => void tab.conn.reconnect(s.transport === 'relay' ? 'auto' : 'relay')}
          disabled={s.reconnectsLeft === 0}
          title={
            s.transport === 'relay'
              ? 'Reconnect, trying a direct connection first'
              : 'Reconnect through the relay only: use it when the direct connection fails or is unstable'
          }
        >
          {s.transport === 'relay' ? 'Allow direct' : 'Relay only'}
        </Button>
      </span>
    </div>
  );
}

const STATE_ICON: Partial<Record<ConnSnapshot['status'], LucideIcon>> = {
  failed: Unplug,
  closed: Unplug,
  identity_failed: ShieldAlert,
  limited: Square,
  stale: RotateCw,
};

/** Over a pane that is not connected: what happened, and what to do. */
function PaneState({ tab, col }: { tab: Tab; col: 0 | 1 }) {
  const s = useConn(tab);
  if (s.status === 'open') return null;
  const place = cn('row-start-2 z-10', col === 0 ? 'col-start-1' : 'col-start-2');
  if (s.status === 'loading' || s.status === 'connecting')
    return (
      <div className={cn(place, 'pointer-events-none flex justify-center p-4')}>
        <p
          role="status"
          className="flex h-fit items-center gap-2 rounded-full border border-border bg-surface/95 px-3.5 py-1.5 text-sm shadow-sm"
        >
          <LoaderCircle className="size-4 animate-spin text-muted-foreground" aria-hidden="true" />
          Connecting to {tab.resource.label} on {tab.machineAlias}…
        </p>
      </div>
    );
  const Icon = STATE_ICON[s.status] ?? Unplug;
  return (
    <div className={cn(place, 'flex items-center justify-center bg-background/80 p-4 backdrop-blur-[2px]')}>
      <div className="flex max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-surface p-6 text-center shadow-sm">
        <span
          aria-hidden="true"
          className={cn(
            'grid size-10 place-items-center rounded-full',
            s.status === 'closed' ? 'bg-muted text-secondary-foreground' : 'bg-red-50 text-red-600',
          )}
        >
          <Icon className="size-5" />
        </span>
        <div className="flex flex-col gap-1">
          <p className="font-medium">{statusLabel(s)}</p>
          <p className="text-sm text-muted-foreground">
            {s.detail !== '' ? s.detail : `${tab.resource.label} on ${tab.machineAlias} is not connected.`}
          </p>
        </div>
        {s.status === 'stale' ? (
          <Button size="sm" onClick={() => location.reload()}>
            <RotateCw aria-hidden="true" />
            Reload page
          </Button>
        ) : (
          s.status !== 'identity_failed' && (
            <Button size="sm" onClick={() => void tab.conn.reconnect()} disabled={s.reconnectsLeft === 0}>
              <RotateCw aria-hidden="true" />
              Try again
            </Button>
          )
        )}
      </div>
    </div>
  );
}

function FrameSlot({ tab, pane, bare }: { tab: Tab; pane: 0 | 1 | null; bare: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el !== null && tab.host.el.parentElement === null) void tab.conn.start(el);
  }, [tab]);
  return (
    <div
      className={cn(
        'row-start-2 flex min-h-0 flex-col overflow-hidden bg-surface',
        !bare && 'rounded-b-xl border border-t-0 border-border',
        pane === null ? 'hidden' : pane === 0 ? 'col-start-1' : 'col-start-2',
      )}
      data-testid={`slot-${tab.resource.ref.id}`}
    >
      <div ref={ref} className="min-h-0 flex-1" />
    </div>
  );
}

function EmptyWorkspace() {
  return (
    <div className="flex flex-1 items-center justify-center p-4">
      <div className="flex max-w-sm flex-col items-center gap-3 text-center">
        <span
          aria-hidden="true"
          className="grid size-12 place-items-center rounded-xl border border-border bg-surface text-secondary-foreground"
        >
          <SquareTerminal className="size-5" />
        </span>
        <p className="text-lg font-semibold">Nothing open yet</p>
        <p className="text-sm text-muted-foreground">
          Open a terminal or an app from one of your machines, and it shows here as a tab.
        </p>
        <Button variant="outline" onClick={() => navigate('/machines')}>
          <Server aria-hidden="true" />
          Go to machines
        </Button>
      </div>
    </div>
  );
}

/** The button that ends full screen: small, at the top right, over the pane. */
function ExitFull({ tab, onExit }: { tab: Tab; onExit: () => void }) {
  return (
    <div className="pointer-events-none absolute top-[calc(env(safe-area-inset-top)+0.375rem)] right-[calc(env(safe-area-inset-right)+0.375rem)] z-20">
      <Button
        size="icon-sm"
        variant="outline"
        className="pointer-events-auto opacity-60 shadow-sm hover:opacity-100 focus-visible:opacity-100"
        aria-label={`Exit full screen: ${tab.resource.label} on ${tab.machineAlias}`}
        title="Exit full screen"
        onClick={onExit}
        data-testid="exit-full"
      >
        <Minimize2 aria-hidden="true" />
      </Button>
    </div>
  );
}

export function WorkspaceView({ visible }: { visible: boolean }) {
  const { workspace } = useLem();
  const view = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot);
  const section = useRef<HTMLElement>(null);
  const layer = useMemo(() => new FullscreenLayer(document, keyboardLockOf(navigator)), []);
  const browserFull = useSyncExternalStore(layer.subscribe, () => layer.active);
  const kb = useKeyboardViewport();
  const fullTab = view.full === null ? undefined : view.tabs.find((t) => t.id === view.full);
  const full = visible && fullTab !== undefined;

  // Full screen ends when the workspace is left (another page, sign-out)
  // or its tab closes; browser fullscreen ends with it. Leaving browser
  // fullscreen alone (Escape held, F11) keeps the pane full in the page.
  useEffect(() => {
    if (!visible) workspace.restore();
  }, [visible, workspace]);
  useEffect(() => {
    if (!full) void layer.exit();
  }, [full, layer]);

  // The keys go back to the pane's frame on either change (the button that
  // was pressed is gone), and a screen reader is told what happened.
  const [said, setSaid] = useState('');
  const was = useRef<string | null>(null);
  useEffect(() => {
    const before = was.current;
    was.current = view.full;
    if (before === view.full) return;
    const t = view.tabs.find((x) => x.id === (view.full ?? before));
    if (t !== undefined && t.host.el.isConnected) t.host.el.focus();
    setSaid(
      view.full !== null && t !== undefined
        ? `${t.resource.label} on ${t.machineAlias}, full screen. The exit button is at the top right.`
        : 'Full screen ended.',
    );
  }, [view.full, view.tabs]);

  const enter = (tab: Tab) => {
    // In the click's own task: the browser asks for a user activation.
    if (section.current !== null) void layer.enter(section.current);
    workspace.maximize(tab.id);
  };
  const exit = () => {
    workspace.restore();
    void layer.exit();
  };

  const paneOf = (id: string): 0 | 1 | null => {
    if (full) return id === view.full ? 0 : null;
    return view.panes[0] === id ? 0 : view.split && view.panes[1] === id ? 1 : null;
  };
  const bars = [view.panes[0], view.split ? view.panes[1] : null] as const;
  const empty = view.tabs.length === 0;
  return (
    <section
      ref={section}
      className={cn(
        'flex min-h-0 flex-1 flex-col',
        full
          ? cn(
              'fixed inset-0 z-40 gap-0',
              'pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]',
              fullTab.resource.ref.kind === 'terminal' ? 'bg-black' : 'bg-background',
            )
          : 'gap-2',
        visible ? '' : 'hidden',
      )}
      // Safari on iOS: the keyboard covers the page, so full screen ends
      // where the visible part of the page ends (lib/viewport.ts).
      style={full && kb !== null ? { top: kb.top, height: kb.height, bottom: 'auto' } : undefined}
      aria-label="Workbench"
      data-full={full ? (browserFull ? 'browser' : 'page') : undefined}
    >
      {full && <ExitFull tab={fullTab} onExit={exit} />}
      <p role="status" className="sr-only">
        {said}
      </p>
      {empty && <EmptyWorkspace />}
      <div className={cn('flex items-center gap-2', (empty || full) && 'hidden')}>
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto pb-0.5">
          {view.tabs.map((t) => (
            <TabButton
              key={t.id}
              tab={t}
              active={paneOf(t.id) !== null}
              onSelect={() => workspace.show(t.id)}
              onClose={() => workspace.close(t.id)}
            />
          ))}
        </div>
        <Button
          size="sm"
          variant="outline"
          className={cn(!view.split && 'max-md:hidden')}
          aria-pressed={view.split}
          onClick={() => workspace.toggleSplit()}
        >
          <Columns2 aria-hidden="true" />
          {view.split ? 'Single pane' : 'Split'}
        </Button>
      </div>
      <div
        className={cn(
          'grid min-h-0 flex-1 grid-rows-[auto_1fr]',
          view.split && !full ? 'grid-cols-2 gap-x-3' : 'grid-cols-1',
          empty && 'hidden',
        )}
      >
        {bars.map((id, i) => {
          const tab = view.tabs.find((t) => t.id === id);
          return (
            <div
              key={`bar-${i}`}
              className={cn(
                'row-start-1 rounded-t-xl border border-b-0 bg-surface',
                i === 0 ? 'col-start-1' : 'col-start-2',
                view.split && view.focus === i ? 'border-foreground/60' : 'border-border',
                (i === 1 && !view.split) || full ? 'hidden' : '',
              )}
            >
              {view.split && (
                <button
                  type="button"
                  className={cn(
                    'flex w-full items-center gap-1.5 border-b border-border px-3 py-1 text-left font-mono text-[11px] uppercase tracking-wide focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                    view.focus === i ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
                  )}
                  aria-pressed={view.focus === i}
                  onClick={() => workspace.setFocus(i === 0 ? 0 : 1)}
                >
                  {view.focus === i && <span aria-hidden="true" className="size-1.5 rounded-full bg-brand" />}
                  {i === 0 ? 'Left pane' : 'Right pane'}
                  {view.focus === i ? ' (tabs open here)' : ': choose to open tabs here'}
                </button>
              )}
              {tab ? (
                <PaneBar tab={tab} onFull={() => enter(tab)} />
              ) : (
                <p className="px-3 py-2 text-xs text-muted-foreground">Empty pane: choose a tab.</p>
              )}
            </div>
          );
        })}
        {view.tabs.map((t) => (
          <FrameSlot key={t.id} tab={t} pane={paneOf(t.id)} bare={full} />
        ))}
        {full ? (
          <PaneState key={`state-${fullTab.id}`} tab={fullTab} col={0} />
        ) : (
          bars.map((id, i) => {
            const tab = view.tabs.find((t) => t.id === id);
            return tab ? <PaneState key={`state-${tab.id}`} tab={tab} col={i === 0 ? 0 : 1} /> : null;
          })
        )}
      </div>
    </section>
  );
}
