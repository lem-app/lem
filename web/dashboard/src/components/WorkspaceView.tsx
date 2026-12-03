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
 * The workspace (docs/design/dashboard-workspace.md §4): a tab strip, the
 * rail, one pane or two (side by side or one above the other) and a status
 * bar. Every frame stays in one grid container in creation order and is
 * only placed, shown or hidden by its classes, never moved: moving an
 * iframe in the DOM reloads it, which would drop its connection
 * (workspace/Panes.tsx). The chrome (names, state, path) is drawn here;
 * nothing comes from a frame. A pane's state card is drawn over its frame,
 * in the same grid cell, so the frame never moves for it either.
 *
 * Full screen (docs/adr/0003-implementation-notes.md §G): one tab fills the
 * viewport, with no dashboard chrome but a small exit button, and where the
 * browser offers element fullscreen the workspace element goes fullscreen
 * too. Only the dashboard starts or ends it: no frame message can.
 */

import { AppWindow, Plus, SquareTerminal } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useLem } from '@/app-context';
import { useDialogs } from '@/components/dialogs/controller';
import { Button } from '@/components/ui/button';
import {
  ExitFull,
  FrameSlot,
  GRID,
  PaneFocus,
  PaneHead,
  PANE_NAME,
  PaneState,
  PLACE,
} from '@/components/workspace/Panes';
import { Rail, useRailOpen } from '@/components/workspace/Rail';
import { StatusBar } from '@/components/workspace/StatusBar';
import { TabStrip } from '@/components/workspace/TabStrip';
import { FullscreenLayer, keyboardLockOf } from '@/runtime/fullscreen';
import { useKeyboardViewport } from '@/lib/viewport';
import type { Tab } from '@/runtime/workspace';
import { cn } from '@/lib/utils';

function EmptyWorkspace() {
  const dialogs = useDialogs();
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
        <div className="flex flex-wrap justify-center gap-2">
          <Button onClick={() => dialogs.open({ kind: 'terminal' })}>
            <Plus aria-hidden="true" />
            New terminal
          </Button>
          <Button variant="outline" onClick={() => dialogs.open({ kind: 'app' })}>
            <AppWindow aria-hidden="true" />
            Connect app
          </Button>
        </div>
      </div>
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
  const [rail, toggleRail] = useRailOpen();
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

  const two = view.layout !== 'single';
  const place = full ? 'full' : view.layout;
  const paneOf = (id: string): 0 | 1 | null => {
    if (full) return id === view.full ? 0 : null;
    return view.panes[0] === id ? 0 : two && view.panes[1] === id ? 1 : null;
  };
  const bodyOf = (id: string): string => {
    const p = paneOf(id);
    return p === null ? 'hidden' : PLACE[place].body[p];
  };
  const tabIn = (i: 0 | 1): Tab | undefined => {
    const id = view.panes[i];
    return id === null ? undefined : view.tabs.find((t) => t.id === id);
  };
  const openIds = useMemo(() => new Set(view.tabs.map((t) => t.resource.ref.id)), [view.tabs]);
  const empty = view.tabs.length === 0;
  const panes: readonly (0 | 1)[] = two ? [0, 1] : [0];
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
      aria-label="Workspace"
      data-full={full ? (browserFull ? 'browser' : 'page') : undefined}
      data-layout={view.layout}
    >
      {full && <ExitFull tab={fullTab} onExit={exit} />}
      <p role="status" className="sr-only">
        {said}
      </p>
      <TabStrip
        className={cn(full && 'hidden')}
        tabs={view.tabs}
        active={(id) => paneOf(id) !== null}
        layout={view.layout}
        rail={rail}
        onSelect={(id) => workspace.show(id)}
        onClose={(id) => workspace.close(id)}
        onLayout={(l) => workspace.setLayout(l)}
        onRail={toggleRail}
      />
      <div className="flex min-h-0 flex-1 gap-3">
        <Rail
          openIds={openIds}
          actions={!empty}
          className={cn('max-md:hidden', (!rail || full) && 'hidden')}
        />
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {empty && <EmptyWorkspace />}
          {/* The frames' container: its children never change order. */}
          <div className={cn('grid min-h-0 flex-1', GRID[place], empty && 'hidden')} data-testid="panes">
            {([0, 1] as const).map((i) => {
              const tab = tabIn(i);
              const focused = two && view.focus === i;
              return (
                <div
                  key={`head-${i}`}
                  className={cn(
                    'rounded-t-xl border border-b-0 bg-surface',
                    PLACE[place].head[i],
                    focused ? 'border-foreground/60' : 'border-border',
                  )}
                >
                  {view.layout !== 'single' && (
                    <PaneFocus
                      name={PANE_NAME[view.layout][i]}
                      focused={focused}
                      onFocus={() => workspace.setFocus(i)}
                    />
                  )}
                  {tab ? (
                    <PaneHead tab={tab} onFull={() => enter(tab)} />
                  ) : (
                    <p className="px-3 py-2 text-xs text-muted-foreground">Empty pane: choose a tab.</p>
                  )}
                </div>
              );
            })}
            {view.tabs.map((t) => (
              <FrameSlot key={t.id} tab={t} place={bodyOf(t.id)} bare={full} />
            ))}
            {full ? (
              <PaneState key={`state-${fullTab.id}`} tab={fullTab} place={PLACE.full.body[0]} />
            ) : (
              panes.map((i) => {
                const tab = tabIn(i);
                return tab ? (
                  <PaneState key={`state-${tab.id}`} tab={tab} place={PLACE[place].body[i]} />
                ) : null;
              })
            )}
          </div>
        </div>
      </div>
      <StatusBar tab={tabIn(view.focus)} className={cn((empty || full) && 'hidden')} />
    </section>
  );
}
