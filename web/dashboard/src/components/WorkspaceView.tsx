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
 * The Workspaces view (ADR-0015): the current workspace's panes, tiled
 * (workspace/Tiling.tsx). Every frame stays in one container in creation
 * order and is only placed, shown or hidden, never moved: moving an iframe
 * in the DOM reloads it, which would drop its connection
 * (workspace/Panes.tsx). The chrome (names, state, path) is drawn by the
 * dashboard; nothing comes from a frame.
 *
 * Full screen (docs/adr/0003-implementation-notes.md §G): one tab fills the
 * viewport, with no dashboard chrome but a small exit button, and where the
 * browser offers element fullscreen the workspace element goes fullscreen
 * too. Only the dashboard starts or ends it: no frame message can.
 */

import { CloudSlashIcon } from '@phosphor-icons/react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { terminalCreate } from '@/api/operations';
import { useLem } from '@/app-context';
import { useDialogs } from '@/components/dialogs/controller';
import { useCreateResource } from '@/components/dialogs/create';
import { Button } from '@/components/ui/button';
import { Alert } from '@/components/ui/card';
import { ExitFull, giveTab, type BesideAction } from '@/components/workspace/Panes';
import { TabSignalKeeper } from '@/components/workspace/TabSignals';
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
import { WorkspaceFull, accessEnded, type Tab } from '@/runtime/workspace';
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
function KeysLineView({ line }: { line: KeysLine | null }) {
  return (
    <p
      role="status"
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

  // The panes the tiling shows (runtime/workspace.ts shownPanes).
  const shown = new Set(workspace.shownPanes());
  const isShown = (id: string): boolean => shown.has(id);
  const beside = useBeside(setSaid);
  // The frames' slots in the order the tabs were made, which never changes:
  // a tab opened next to another goes there in the strip, not in the DOM.
  const slots = useMemo(() => [...view.tabs].sort((a, b) => a.seq - b.seq), [view.tabs]);
  // Names of every tab seen, for a keys line about one gone already.
  const known = useRef(new Map<string, Tab>());
  for (const t of view.tabs) known.current.set(t.id, t);

  // The keys line (ADR-0015 §6.2): where the keys are, for KEYS_LINE_MS,
  // after they moved without the user's own act; the pane that tried to take
  // them is marked meanwhile.
  const [line, setLine] = useState<KeysLine | null>(null);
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
        if (t?.idle === null) giveTab(t);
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
            shown: visible && isShown(t.id) && !accessEnded(t),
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
    if (t?.idle === null && t.host.el.isConnected && visible && isShown(t.id)) {
      giveTab(t, () => workspace.gaveKeys());
    }
  });
  // The ring: where the keys really are, not the pane tabs open in.
  const keys = useSyncExternalStore(guard.subscribe, () => guard.holder);
  const granted = useSyncExternalStore(guard.subscribe, () => guard.granted);
  const [prefs] = useViewPrefs();
  // The workspace is kept as version 2 (session/page.ts): it has tiles once
  // constructed.
  if (view.tiles === null) return null;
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
        <KeysLineView line={full ? null : line} />
      </div>
      {/* Every terminal's signals kept told whether it is looked at: a
            pane's header is drawn only while its pane is (TabSignals.tsx).
            Looked at: this view on
            the page, the pane shown, and its frame with the keys (ADR-0015
            §10: a bell is a dot on the header until the pane has the keys). */}
      {slots.map((t) => (
        <TabSignalKeeper key={`signals-${t.id}`} tab={t} active={visible && isShown(t.id) && keys === t.id} />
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
        typing={typing && !full}
      />
    </section>
  );
}
