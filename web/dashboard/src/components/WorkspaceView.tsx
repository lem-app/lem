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

import {
  AppWindowIcon,
  CircleNotchIcon,
  CloudSlashIcon,
  PlusIcon,
  TerminalWindowIcon,
} from '@phosphor-icons/react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { terminalCreate } from '@/api/operations';
import { useLem } from '@/app-context';
import { useDialogs } from '@/components/dialogs/controller';
import { useCreateResource } from '@/components/dialogs/create';
import { Button } from '@/components/ui/button';
import { Alert } from '@/components/ui/card';
import {
  ExitFull,
  FrameSlot,
  PaneFocus,
  PaneHead,
  PANE_NAME,
  PaneState,
  type BesideAction,
} from '@/components/workspace/Panes';
import { Rail } from '@/components/workspace/Rail';
import { StatusBar } from '@/components/workspace/StatusBar';
import { TabSignalKeeper } from '@/components/workspace/TabSignals';
import { TabStrip } from '@/components/workspace/TabStrip';
import { Tiling } from '@/components/workspace/Tiling';
import { WorkspaceList } from '@/components/workspace/WorkspaceList';
import { LIST_MOUNT } from '@/components/workspace/workspace-list-mount';
import { useViewPrefs } from '@/components/workspace/tiling/view-prefs';
import {
  closedText,
  keysMovedLine,
  keysTriedLine,
  movedText,
  strikeText,
  type KeysAt,
} from '@/components/workspace/keys';
import { useInventory } from '@/lib/inventory';
import { namesOn, nextName } from '@/lib/names';
import { useSharing } from '@/lib/share-store';
import { useToast } from '@/lib/toasts';
import { FocusGuard, typable, type GuardFrame } from '@/runtime/focus-guard';
import { dropWaitingGive } from '@/runtime/frame-host';
import { FullscreenLayer, keyboardLockOf } from '@/runtime/fullscreen';
import { leaf } from '@/runtime/layout/model';
import { place, type Placed } from '@/runtime/layout/place';
import {
  CHROME_AWAY_AFTER,
  chromeAway,
  useCompact,
  useFocusedElement,
  useHeld,
  useKeyboardUp,
  useKeyboardViewport,
  useNarrow,
  useStillWhilePressed,
  watchPress,
} from '@/lib/viewport';
import { WorkspaceFull, accessEnded, type Layout, type Tab } from '@/runtime/workspace';
import type { SyncStatus } from '@/runtime/workspace-sync';
import { cn } from '@/lib/utils';

/** What a pane's `+` names a terminal after when its tab has no name yet
 * (the terminal dialog's default). */
const NEW_TERMINAL_NAME = 'shell';

/**
 * What a pane head's `+` does for `tab`: for an app, a second tab onto it (its
 * own frame and connection); for a terminal, a new terminal on the same
 * machine (a fresh shell, no dialog), not a second view of the same shell,
 * named after the tab's with the next free number on that machine ("shell"
 * makes "shell 2": lib/names.ts). Either opens next to the tab. Like the
 * other creates, both need the machine online, as the inventory last said.
 */
function useBeside(said: (s: string) => void): (tab: Tab) => BesideAction {
  const { workspace } = useLem();
  const dialogs = useDialogs();
  const create = useCreateResource();
  const inv = useInventory();
  const [making, setMaking] = useState<ReadonlySet<string>>(new Set());
  // Given up (signed out), or refused as the workspace is full (it says so).
  const aborted = (e: unknown) =>
    (e instanceof DOMException && e.name === 'AbortError') || e instanceof WorkspaceFull;
  const up = (machineId: string) => inv.active.some((m) => m.machine_id === machineId && m.online);
  // Another tab onto the same app, next to this one.
  const again = (tab: Tab): BesideAction => ({
    label: `Open ${tab.label} in another tab`,
    title: `Open ${tab.label} again in a new tab, next to this one`,
    disabled: tab.item === null || tab.idle === 'offline' || !up(tab.machineId),
    run: () => {
      if (tab.item === null) return;
      workspace.beside(tab.id, tab.machineId, tab.machineAlias, tab.item).catch((e: unknown) => {
        if (!aborted(e)) throw e;
      });
    },
  });
  // A new terminal on the tab's machine, next to it. The engine refuses a name
  // the machine's list did not show taken (not read yet, or taken meanwhile
  // from another device) with name_taken: the list is read again and the
  // next free name tried once, under a new key. Refused otherwise (the
  // machine went away, say), or again: the terminal dialog, preset to the
  // machine.
  const fresh = (tab: Tab): BesideAction => ({
    label: `New terminal on ${tab.machineAlias}`,
    title: `A new terminal on ${tab.machineAlias}, opened next to this one`,
    disabled: tab.idle === 'offline' || !up(tab.machineId) || making.has(tab.id),
    run: () => {
      const { id, machineId, machineAlias } = tab;
      setMaking((m) => new Set(m).add(id));
      said(`Making a terminal on ${machineAlias}…`);
      // A kept tab not confirmed yet has a placeholder for a name.
      const base = tab.item === null ? NEW_TERMINAL_NAME : tab.label;
      const name = nextName(base, namesOn(inv, machineId, 'terminal'));
      const make = async () => {
        const out = await create(machineId, terminalCreate(machineId, name));
        if (out.kind !== 'error' || out.code !== 'name_taken' || workspace.signal.aborted) return out;
        const list = await inv.reloadMachine(machineId);
        if (list === null) return out;
        const taken = list.resources.filter((r) => r.ref.kind === 'terminal').map((r) => r.label);
        // The refused name too, in case the list does not show its holder yet.
        return create(machineId, terminalCreate(machineId, nextName(base, [...taken, name])));
      };
      void make()
        .then(async (out) => {
          if (workspace.signal.aborted) return;
          if (out.kind !== 'created') {
            dialogs.open({ kind: 'terminal', machineId });
            return;
          }
          await workspace.beside(id, machineId, machineAlias, out.item);
        })
        .catch((e: unknown) => {
          if (!aborted(e)) throw e;
        })
        .finally(() =>
          setMaking((m) => {
            const next = new Set(m);
            next.delete(id);
            return next;
          }),
        );
    },
  });
  return (tab) => (tab.ref.kind === 'app' ? again(tab) : fresh(tab));
}

const noSubscribe = () => () => {};

/** Where the workspace is with the control plane (saved when no sync runs). */
function useSyncStatus(): SyncStatus {
  const sync = useLem().workspaceSync;
  return useSyncExternalStore(sync?.subscribe ?? noSubscribe, () => sync?.status ?? 'saved');
}

/**
 * A write the control plane refused, or one the dashboard's own check kept
 * back (ADR-0015 §4.6; version 2 only): said until a write succeeds or the
 * user chooses the stored layout or another try.
 */
function RefusedWrite() {
  const sync = useLem().workspaceSync;
  const refused = useSyncExternalStore(sync?.subscribe ?? noSubscribe, () => sync?.refused ?? false);
  if (sync === undefined || !refused) return null;
  return (
    <Alert variant="warning" data-testid="workspace-refused" className="items-center py-2">
      <div className="flex flex-wrap items-center gap-3">
        <span className="min-w-0 flex-1">Your layout could not be saved</span>
        <Button size="sm" variant="ghost" onClick={() => sync.useSaved()}>
          Use the saved layout
        </Button>
        <Button size="sm" variant="ghost" onClick={() => sync.tryAgain()}>
          Try again
        </Button>
      </div>
    </Alert>
  );
}

/** How long the keys line stays (ADR-0015 §6.2). */
export const KEYS_LINE_MS = 5000;

/** What the keys line says, and the pane that tried to take the keys (its
 * one-time mark), until it goes. */
interface KeysLine {
  text: string;
  tried: string | null;
}

/** The keys line: where the keys are, after they moved without the user's
 * own act. A live region, so a screen reader is told the same. Drawn over
 * the top of the panes, under the tab strip, taking no pointer: in the flow
 * it would resize every frame as it came and went, and a terminal's resize
 * reaches its engine and every viewer (ADR-0015 §5.2). */
function KeysLineView({ line, pane = false }: { line: KeysLine | null; pane?: boolean }) {
  return (
    <p
      role="status"
      data-pane-mode={pane ? 'true' : undefined}
      className={cn(
        line === null
          ? 'sr-only'
          : 'pointer-events-none absolute top-full left-1/2 z-30 mt-1 max-w-[calc(100%-1rem)] -translate-x-1/2 truncate rounded-full border border-border bg-surface px-3 py-1 text-xs shadow-sm',
      )}
      data-testid="keys-line"
    >
      {line?.text ?? ''}
    </p>
  );
}

/** Until the workspace is read: never an empty one that is then filled. */
function LoadingWorkspace() {
  return (
    <div className="flex flex-1 items-center justify-center p-4">
      <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <CircleNotchIcon className="size-4 animate-spin" aria-hidden="true" />
        Loading your workspace…
      </p>
    </div>
  );
}

function EmptyWorkspace() {
  const dialogs = useDialogs();
  return (
    <div className="flex flex-1 items-center justify-center p-4">
      <div className="flex max-w-sm flex-col items-center gap-3 text-center">
        <span
          aria-hidden="true"
          className="grid size-12 place-items-center rounded-xl border border-border bg-surface text-secondary-foreground"
        >
          <TerminalWindowIcon className="size-5" weight="regular" />
        </span>
        <p className="text-lg font-semibold">Nothing open yet</p>
        <p className="text-sm text-muted-foreground">
          Open a terminal or an app from one of your machines, and it shows here as a tab.
        </p>
        <div className="flex flex-wrap justify-center gap-2">
          <Button onClick={() => dialogs.open({ kind: 'terminal' })}>
            <PlusIcon aria-hidden="true" />
            New terminal
          </Button>
          <Button variant="outline" onClick={() => dialogs.open({ kind: 'app' })}>
            <AppWindowIcon aria-hidden="true" />
            Connect app
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * Typing in a terminal on a phone, the on-screen keyboard up: whether the
 * chrome over the workspace steps aside so the terminal keeps its rows
 * (lib/viewport.ts, chromeAway). It goes once the frame has had time to
 * see the keyboard (CHROME_AWAY_AFTER: its key bar shows), and comes back
 * at once with the keyboard's going or the focus's leaving the terminal,
 * but never during a press (useStillWhilePressed).
 * onWorkspace: the workspace is the page; full: a tab is full screen.
 */
export function useChromeAway(onWorkspace: boolean, full: boolean): boolean {
  const { workspace } = useLem();
  const compact = useCompact();
  const keyboard = useKeyboardUp();
  const focused = useFocusedElement();
  const terminal = useSyncExternalStore(workspace.subscribe, () =>
    workspace.snapshot.tabs.some(
      (t) => t.ref.kind === 'terminal' && t.host !== null && t.host.el === focused,
    ),
  );
  return useStillWhilePressed(
    useHeld(chromeAway({ onWorkspace, full, compact, keyboard, terminal }), CHROME_AWAY_AFTER),
  );
}

export function WorkspaceView({
  visible,
  typing = false,
}: {
  visible: boolean;
  /** Typing in a terminal on a phone, the keyboard up (AppShell,
   * chromeAway): no tab strip or status bar, so the terminal keeps its
   * rows; the pane head (and a guest's line) stays. */
  typing?: boolean;
}) {
  const { workspace } = useLem();
  const view = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot);
  const section = useRef<HTMLElement>(null);
  const layer = useMemo(() => new FullscreenLayer(document, keyboardLockOf(navigator)), []);
  const browserFull = useSyncExternalStore(layer.subscribe, () => layer.active);
  const kb = useKeyboardViewport();
  const narrow = useNarrow();
  const status = useSyncStatus();
  const rail = view.rail;
  const inv = useInventory();
  const fullTab = view.full === null ? undefined : view.tabs.find((t) => t.id === view.full);
  const full = visible && fullTab !== undefined;

  // Full screen ends when the workspace is left (another page, sign-out)
  // or its tab closes; browser fullscreen ends with it. Leaving browser
  // fullscreen alone (Escape held, F11) keeps the pane full in the page.
  useEffect(() => {
    if (!visible) workspace.restore();
  }, [visible, workspace]);
  // Kept tabs connect only when shown on this page, and only once the
  // inventory has confirmed them (runtime/workspace.ts).
  useEffect(() => {
    workspace.setShown(visible);
  }, [visible, workspace]);
  useEffect(() => {
    workspace.reconcile(inv);
  }, [inv, workspace]);
  // A tab adopted after the inventory was read waits for a newer read
  // before it can be dropped: this asks for one (runtime/workspace.ts).
  const { reload, reloadMachine } = inv;
  useEffect(() => {
    workspace.setRefetch((m) => void (m === null ? reload() : reloadMachine(m)));
    return () => workspace.setRefetch(null);
  }, [workspace, reload, reloadMachine]);
  // A phone shows one pane, the focused one, and leaves the layout as it is.
  useEffect(() => {
    workspace.setNarrow(narrow);
  }, [narrow, workspace]);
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
    if (t?.host?.el.isConnected === true) t.host.focus();
    setSaid(
      view.full !== null && t !== undefined
        ? `${t.label} on ${t.machineAlias}, full screen. The exit button is at the top right.`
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

  // A share's pane synced from another device connects once Shared with me
  // says its share is active (runtime/workspace.ts, reconcileShares).
  const { shared } = useSharing();
  useEffect(() => {
    workspace.reconcileShares(shared);
  }, [shared, workspace]);
  // A press in the dashboard holds another device's document back until its
  // release, base and all (ADR-0015 §4.6, §5.2); step 3's drags hold too.
  useEffect(() => watchPress((p) => workspace.hold(p, 'press')), [workspace]);

  // What is shown: the tree of this device's panes (one pane on a narrow
  // screen, whatever the layout), each slot placed in one grid from it
  // (runtime/layout/place.ts); full screen, the one tab alone. No slot is
  // ever moved in the DOM, only placed or hidden.
  const layout: Layout = narrow ? 'single' : view.layout;
  const placed = place(workspace.shownTree(narrow));
  const fullPlaced = full ? place(leaf(fullTab.id)) : null;
  const shownPanes = placed.leaves.map((p) => p.leaf.pane);
  const focus = narrow ? 0 : view.focus;
  const two = layout !== 'single';
  /** Where a tab's frame is: its leaf's place, or none (hidden). */
  const bodyOf = (id: string): Placed | null =>
    fullPlaced !== null
      ? id === view.full
        ? (fullPlaced.leaves[0] ?? null)
        : null
      : (placed.leaves.find((p) => p.leaf.pane === id) ?? null);
  // Version 2 (LEM_PANES): the panes the tiling shows (runtime/workspace.ts shownPanes).
  const v2 = view.tiles !== null;
  const shownV2 = new Set(v2 ? workspace.shownPanes() : []);
  const paneOf = (id: string): number | null =>
    v2 ? (shownV2.has(id) ? 0 : null) : (bodyOf(id)?.index ?? null);
  const tabIn = (i: number): Tab | undefined => {
    const id = shownPanes[i] ?? null;
    return id === null ? undefined : view.tabs.find((t) => t.id === id);
  };
  const beside = useBeside(setSaid);
  // The frames' slots in the order the tabs were made, which never changes:
  // a tab opened next to another goes there in the strip, not in the DOM.
  const slots = useMemo(() => [...view.tabs].sort((a, b) => a.seq - b.seq), [view.tabs]);
  const empty = view.tabs.length === 0;
  const loading = empty && status === 'loading';
  // Names of every tab seen, for a keys line about one gone already.
  const known = useRef(new Map<string, Tab>());
  for (const t of view.tabs) known.current.set(t.id, t);

  // The keys line (ADR-0015 §6.2): where the keys are, for KEYS_LINE_MS,
  // after they moved without the user's own act; the pane that tried to take
  // them is marked meanwhile.
  const [line, setLine] = useState<KeysLine | null>(null);
  // Pane mode's line (§6.4; Tiling): in the keys line's place while it is on.
  const [hint, setHint] = useState<string | null>(null);
  useEffect(() => {
    if (line === null) return;
    const t = setTimeout(() => setLine(null), KEYS_LINE_MS);
    return () => clearTimeout(t);
  }, [line]);

  // A frame has the keys only by the dashboard's act (runtime/focus-guard.ts):
  // every other frame is under a cover, a press on which gives it them. One
  // found with the keys otherwise loses them at once, and the user is told
  // (a note that stays until dismissed); an app's third time in 10 minutes
  // closes its tab. Hidden frames are watched too, on every page.
  const toast = useToast();
  const guard = useMemo(
    () =>
      new FocusGuard(document, {
        onStrike: () => {},
        home: () => null,
        give: () => {},
        rearm: () => {},
        userField: () => {},
      }),
    [],
  );
  useLayoutEffect(() => guard.start(), [guard]);
  useLayoutEffect(() => {
    guard.hooks = {
      home: () => (visible ? section.current : null),
      give: (id) => {
        const t = slots.find((x) => x.id === id);
        if (t?.idle === null) t.host.focus();
      },
      rearm: (id) => {
        const t = slots.find((x) => x.id === id);
        if (t?.idle === null) t.host.rearm();
      },
      // The user in a field of the Workspace's page (search, a rename): a
      // tab shown before, its frame not yet drawn or up, gets no keys later.
      userField: () => {
        workspace.dropKeys();
        dropWaitingGive();
      },
      // The frame with the keys stopped being shown by no act of the user's
      // here (§6.3 rule 3): the guard put them on the Workspace; the line
      // says so. The user's own switch says nothing: they moved them.
      moved: (id, auto) => {
        if (visible && auto) setLine({ text: keysMovedLine(known.current.get(id)), tried: null });
      },
      onStrike: (s) => {
        const tab = view.tabs.find((t) => t.id === s.frame);
        const had = s.had === null ? undefined : view.tabs.find((t) => t.id === s.had);
        if (visible) {
          const a = document.activeElement;
          const at: KeysAt = a instanceof HTMLElement && typable(a) ? 'field' : 'workspace';
          setLine({ text: keysTriedLine(tab, at), tried: s.last ? null : s.frame });
        }
        // An app that kept receiving the keys: Lem cannot stop a frame
        // taking them (inert does not, on Chromium and WebKit: measured), so
        // its tab is closed.
        if (s.last) {
          workspace.close(s.frame);
          toast({
            tone: 'warning',
            text: closedText(tab, had),
            sticky: true,
            key: `keys:${s.frame}`,
            replace: true,
          });
          return;
        }
        toast({
          tone: 'warning',
          text: s.kind === 'app' ? strikeText(tab, had) : movedText(tab, had),
          sticky: true,
          key: `keys:${s.frame}`,
          ...(s.kind === 'app'
            ? { action: { label: 'Close tab', run: () => workspace.close(s.frame) } }
            : {}),
        });
      },
    };
    // A terminal's word that its window took or lost the keys (ADR-0015
    // §6.6): the guard reads at once and arms it again only if it gave it
    // them.
    for (const t of slots) if (t.idle === null) t.host.onKeys = (has) => guard.keys(t.id, has);
  });
  // A share's pane whose access ended is a card, not the resource: not shown
  // for the keys (§6.3 rule 3).
  const guarded: GuardFrame[] = slots.flatMap((t) =>
    t.idle === null
      ? [
          {
            id: t.id,
            el: t.host.el,
            kind: t.ref.kind,
            shown: visible && paneOf(t.id) !== null && !accessEnded(t),
          },
        ]
      : [],
  );
  // Whether this render follows a change of no act of the user's on this
  // device (another device's document, an inventory read, a share's end):
  // the frame with the keys that it hid is hushed (§6.3 rule 3). Before the
  // browser paints the change, as the slot is hidden: a key pressed between
  // the paint and a passive effect would not be (review of #302, S3-2).
  const autoSeen = useRef(workspace.autoMark);
  useLayoutEffect(() => {
    const mark = workspace.autoMark;
    const auto = mark !== autoSeen.current;
    autoSeen.current = mark;
    guard.setFrames(guarded, { auto });
  });
  // A frame reloaded in a new element (the "Still loading" Reload, a build
  // mismatch at the open): the guard follows it at once, not at the next
  // render, or it takes the next give to it for an unknown frame's grab.
  useEffect(() => {
    const stops = slots.flatMap((t) =>
      t.idle === null ? [t.host.onElement((el, was) => guard.swap(was, el))] : [],
    );
    return () => stops.forEach((stop) => stop());
  }, [guard, slots]);
  // The tab the user showed here gets the keys, once its frame is drawn.
  useEffect(() => {
    const id = workspace.wantsKeys();
    const t = id === null ? undefined : view.tabs.find((x) => x.id === id);
    if (t?.idle === null && t.host.el.isConnected && visible && paneOf(t.id) !== null) {
      workspace.gaveKeys();
      t.host.focus();
    }
  });
  // The ring: where the keys really are, not the pane tabs open in.
  const keys = useSyncExternalStore(guard.subscribe, () => guard.holder);
  const granted = useSyncExternalStore(guard.subscribe, () => guard.granted);
  const [prefs] = useViewPrefs();
  if (view.tiles !== null)
    return (
      <section
        ref={section}
        // Where the focus guard puts the keys when no frame is to have them.
        tabIndex={-1}
        className={cn(
          'flex min-h-0 flex-1 flex-col outline-none',
          full
            ? cn(
                'fixed inset-0 z-40 gap-0',
                'pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]',
                kb === null && 'pb-[env(safe-area-inset-bottom)]',
                fullTab.ref.kind === 'terminal' ? 'bg-black' : 'bg-background',
              )
            : 'gap-1.5',
          visible ? '' : 'hidden',
        )}
        style={full && kb !== null ? { top: kb.top, height: kb.height, bottom: 'auto' } : undefined}
        aria-label="Workspace"
        // Pane mode's chord (ADR-0015 §6.4), for assistive technology.
        aria-keyshortcuts="Control+Shift+Space"
        data-full={full ? (browserFull ? 'browser' : 'page') : undefined}
        data-panes="tiling"
        data-layout={view.layout}
        data-typing={typing && !full ? 'true' : undefined}
      >
        {full && <ExitFull tab={fullTab} onExit={exit} />}
        <p role="status" className="sr-only">
          {said}
        </p>
        {LIST_MOUNT === 'toolbar' && !full && !prefs.focus && !narrow && <WorkspaceList mount="toolbar" />}
        {view.notice !== null && !full && (
          <Alert variant="warning" data-testid="workspace-notice" className="items-center py-2">
            <div className="flex items-center gap-3">
              <span className="min-w-0 flex-1">{view.notice}</span>
              <Button size="sm" variant="ghost" onClick={() => workspace.dismissNotice()}>
                Dismiss
              </Button>
            </div>
          </Alert>
        )}
        {!full && <RefusedWrite />}
        {status === 'unsaved' && !full && (
          <p
            className="flex shrink-0 items-center gap-1 self-end px-1 text-xs text-muted-foreground"
            data-testid="workspace-unsaved"
          >
            <CloudSlashIcon className="size-3.5" aria-hidden="true" />
            Not saved
          </p>
        )}
        {/* The keys line, over the top of the panes. */}
        <div className="relative">
          <KeysLineView
            line={full ? null : hint !== null ? { text: hint, tried: null } : line}
            pane={!full && hint !== null}
          />
        </div>
        {/* Every terminal's signals kept told whether it is looked at, as the
            tab strip's tabs do with LEM_PANES off: a pane's header is drawn
            only while its pane is (TabSignals.tsx). Looked at: this view on
            the page, the pane shown, and its frame with the keys (ADR-0015
            §10: a bell is a dot on the header until the pane has the keys). */}
        {slots.map((t) => (
          <TabSignalKeeper
            key={`signals-${t.id}`}
            tab={t}
            active={visible && paneOf(t.id) !== null && keys === t.id}
          />
        ))}
        <Tiling
          view={view}
          tiles={view.tiles}
          slots={slots}
          visible={visible}
          narrow={narrow}
          keys={keys}
          granted={granted}
          tried={line?.tried ?? null}
          onGive={() => workspace.gaveKeys()}
          onFull={enter}
          beside={beside}
          said={setSaid}
          onHint={setHint}
          typing={typing && !full}
        />
      </section>
    );
  return (
    <section
      ref={section}
      // Where the focus guard puts the keys when no frame is to have them.
      tabIndex={-1}
      className={cn(
        'flex min-h-0 flex-1 flex-col outline-none',
        full
          ? cn(
              'fixed inset-0 z-40 gap-0',
              'pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]',
              // The keyboard covers the home indicator (AppShell).
              kb === null && 'pb-[env(safe-area-inset-bottom)]',
              fullTab.ref.kind === 'terminal' ? 'bg-black' : 'bg-background',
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
      data-typing={typing && !full ? 'true' : undefined}
    >
      {full && <ExitFull tab={fullTab} onExit={exit} />}
      <p role="status" className="sr-only">
        {said}
      </p>
      {/* No box of its own when the strip is hidden: the column's gaps stay as they were. */}
      <div className={cn('relative', (full || typing) && 'hidden')}>
        <TabStrip
          className={cn((full || typing) && 'hidden')}
          tabs={view.tabs}
          active={(id) => paneOf(id) !== null}
          current={shownPanes[focus] ?? null}
          layout={view.layout}
          rail={rail}
          onSelect={(id) => workspace.show(id)}
          onClose={(id) => workspace.close(id)}
          onLayout={(l) => workspace.setLayout(l)}
          onRail={() => workspace.setRail(!rail)}
        />
        <KeysLineView line={full ? null : line} />
      </div>
      {view.notice !== null && !full && (
        <Alert variant="warning" data-testid="workspace-notice" className="items-center py-2">
          <div className="flex items-center gap-3">
            <span className="min-w-0 flex-1">{view.notice}</span>
            <Button size="sm" variant="ghost" onClick={() => workspace.dismissNotice()}>
              Dismiss
            </Button>
          </div>
        </Alert>
      )}
      {!full && <RefusedWrite />}
      <div className="flex min-h-0 flex-1 gap-3">
        <Rail actions={!empty} className={cn('max-md:hidden', (!rail || full) && 'hidden')} />
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {loading ? <LoadingWorkspace /> : empty && <EmptyWorkspace />}
          {/* The frames' container, one grid drawn from the tree: its
              children never change order; heads first, in tree order. */}
          <div
            className={cn('grid min-h-0 flex-1 gap-x-3', empty && 'hidden')}
            style={(fullPlaced ?? placed).grid}
            data-testid="panes"
          >
            {placed.leaves.map((p) => {
              const i = p.index === 1 ? 1 : 0;
              const tab = tabIn(p.index);
              const focused = two && focus === i;
              const keyed = tab !== undefined && tab.id === keys;
              const tried = tab !== undefined && line?.tried === tab.id;
              return (
                <div
                  key={`head-${p.index}`}
                  className={cn(
                    'rounded-t-xl border border-b-0 bg-surface',
                    full ? 'hidden' : p.below && 'mt-3',
                    keyed ? 'border-brand' : 'border-border',
                    // The pane that tried to take the keys, while the line says so.
                    tried && 'ring-2 ring-amber-500',
                  )}
                  style={full ? undefined : p.head}
                  data-testid={`pane-top-${p.index}`}
                  data-keys={keyed ? 'true' : undefined}
                  data-tried={tried ? 'true' : undefined}
                >
                  {layout !== 'single' && (
                    <PaneFocus
                      name={PANE_NAME[layout][i]}
                      focused={focused}
                      onFocus={() => workspace.setFocus(i)}
                    />
                  )}
                  {keyed && <span className="sr-only">Has the keyboard.</span>}
                  {tab ? (
                    <PaneHead tab={tab} onFull={() => enter(tab)} beside={beside(tab)} shown={visible} />
                  ) : (
                    <p className="px-3 py-2 text-xs text-muted-foreground">Empty pane: choose a tab.</p>
                  )}
                </div>
              );
            })}
            {slots.map((t) => {
              const b = bodyOf(t.id);
              return (
                <FrameSlot
                  key={t.id}
                  tab={t}
                  place={b === null ? 'hidden' : ''}
                  area={b?.body}
                  bare={full}
                  keys={t.id === keys}
                  covered={t.id !== granted}
                  // The user's own give ends the one an open was waiting to make.
                  onGive={() => workspace.gaveKeys()}
                />
              );
            })}
            {full ? (
              <PaneState key={`state-${fullTab.id}`} tab={fullTab} area={fullPlaced?.leaves[0]?.body} />
            ) : (
              placed.leaves.map((p) => {
                const tab = tabIn(p.index);
                return tab ? <PaneState key={`state-${tab.id}`} tab={tab} area={p.body} /> : null;
              })
            )}
          </div>
        </div>
      </div>
      <StatusBar
        tab={empty ? null : tabIn(focus)}
        unsaved={status === 'unsaved'}
        className={cn(((empty && status !== 'unsaved') || full || typing) && 'hidden')}
      />
    </section>
  );
}
