// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Frames are never moved in the DOM: moving an iframe reloads it and drops its connection.
// Only the dashboard starts or ends full screen; no frame message can.

import { CloudSlashIcon } from '@phosphor-icons/react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Button } from '@lem/design-system/react/button';
import { Alert, AlertRow } from '@lem/design-system/react/card';
import { cn } from '@lem/design-system/react/cn';
import { useNarrow } from '@lem/design-system/react/viewport';
import { terminalCreate } from '@/api/operations';
import { useLem } from '@/app-context';
import { useDialogs } from '@/components/dialogs/controller';
import { useCreateResource } from '@/components/dialogs/create';
import { Reminder } from '@/components/lock/Reminder';
import { ToolbarColour } from '@/components/shell/ToolbarColour';
import { FullBar } from '@/components/workspace/FullBar';
import { useBackdrop } from '@/components/workspace/agent-bar';
import { giveTab, type BesideAction } from '@/components/workspace/Panes';
import { NoWorkspaces } from '@/components/workspace/NoWorkspaces';
import { useSyncStatus, type Without } from '@/components/workspace/sync-status';
import { TabSignalKeeper } from '@/components/workspace/TabSignals';
import { Tiling } from '@/components/workspace/Tiling';
import { WorkspaceList } from '@/components/workspace/WorkspaceList';
import { LIST_MOUNT } from '@/components/workspace/workspace-list-mount';
import { edgeToEdge, useViewPrefs } from '@/components/workspace/tiling/view-prefs';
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
  chromeAway,
  useCompact,
  useFocusedElement,
  useKeyboardUp,
  useKeyboardLayout,
  useOverhang,
  watchPress,
} from '@/lib/viewport';
import { WorkspaceFull, frameAway, type Tab } from '@/runtime/workspace';

const NEW_TERMINAL_NAME = 'shell';

function useBeside(said: (s: string) => void): (tab: Tab) => BesideAction {
  const { workspace } = useLem();
  const dialogs = useDialogs();
  const create = useCreateResource();
  const inv = useInventory();
  const [making, setMaking] = useState<ReadonlySet<string>>(new Set());
  const aborted = (e: unknown) =>
    (e instanceof DOMException && e.name === 'AbortError') || e instanceof WorkspaceFull;
  const up = (machineId: string) => inv.active.some((m) => m.machine_id === machineId && m.online);
  const again = (tab: Tab): BesideAction => ({
    label: 'Duplicate',
    disabled: tab.item === null || tab.idle === 'offline' || !up(tab.machineId),
    run: (side) => {
      if (tab.item === null) return;
      workspace
        .beside(tab.id, tab.machineId, tab.machineAlias, tab.item, undefined, side)
        .catch((e: unknown) => {
          if (!aborted(e)) throw e;
        });
    },
  });
  // The engine refuses a name the list did not show taken with name_taken: the list is read again
  // and the next free name tried once, under a new key.
  const fresh = (tab: Tab): BesideAction => ({
    label: 'New terminal',
    disabled: tab.idle === 'offline' || !up(tab.machineId) || making.has(tab.id),
    run: (side) => {
      const { id, machineId, machineAlias } = tab;
      setMaking((m) => new Set(m).add(id));
      said(`Making a terminal on ${machineAlias}…`);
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
          await workspace.beside(id, machineId, machineAlias, out.item, undefined, side);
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

// Where the panes meet the edges, a notice keeps its own room from them.
const noticeRoom = (flush: boolean): string => (flush ? 'm-2 w-auto' : 'max-md:m-2 max-md:w-auto');

function RefusedWrite({ flush }: { flush: boolean }) {
  const sync = useLem().workspaceSync;
  const refused = useSyncExternalStore(sync?.subscribe ?? noSubscribe, () => sync?.refused ?? false);
  if (sync === undefined || !refused) return null;
  return (
    <Alert
      variant="warning"
      data-testid="workspace-refused"
      className={cn('py-2 lg:items-center', noticeRoom(flush))}
    >
      <AlertRow
        actions={
          <>
            <Button size="sm" variant="ghost" onClick={() => sync.useSaved()}>
              Use the saved layout
            </Button>
            <Button size="sm" variant="ghost" onClick={() => sync.tryAgain()}>
              Try again
            </Button>
          </>
        }
      >
        Your layout could not be saved
      </AlertRow>
    </Alert>
  );
}

export const KEYS_LINE_MS = 5000;

interface KeysLine {
  text: string;
  tried: string | null;
}

// Over the panes, not in the flow: in the flow it would resize every frame, and a terminal's resize
// reaches its engine and every viewer.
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
  return chromeAway({ onWorkspace, full, compact, keyboard, terminal });
}

export function WorkspaceView({
  visible,
  settled = true,
  typing = false,
  without = null,
}: {
  visible: boolean;
  // False while the address names a workspace not found yet: the one kept in its place connects
  // nothing.
  settled?: boolean;
  typing?: boolean;
  without?: Without | null;
}) {
  const { workspace } = useLem();
  const view = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot);
  const section = useRef<HTMLElement>(null);
  const layer = useMemo(() => new FullscreenLayer(document, keyboardLockOf(navigator)), []);
  const browserFull = useSyncExternalStore(layer.subscribe, () => layer.active);
  const { kb } = useKeyboardLayout();
  const narrow = useNarrow();
  const status = useSyncStatus();
  const inv = useInventory();
  const fullTab = view.full === null ? undefined : view.tabs.find((t) => t.id === view.full);
  const full = visible && fullTab !== undefined;

  // Leaving browser fullscreen alone (Escape held, F11) keeps the pane full in the page.
  useEffect(() => {
    if (!visible) workspace.restore();
  }, [visible, workspace]);
  useEffect(() => {
    workspace.setShown(visible && settled);
  }, [visible, settled, workspace]);
  useEffect(() => {
    workspace.reconcile(inv);
  }, [inv, workspace]);
  const { reload, reloadMachine } = inv;
  useEffect(() => {
    workspace.setRefetch((m) => void (m === null ? reload() : reloadMachine(m)));
    return () => workspace.setRefetch(null);
  }, [workspace, reload, reloadMachine]);
  useEffect(() => {
    workspace.setNarrow(narrow);
  }, [narrow, workspace]);
  useEffect(() => {
    if (!full) void layer.exit();
  }, [full, layer]);

  const [said, setSaid] = useState('');
  const was = useRef<string | null>(null);
  useEffect(() => {
    const before = was.current;
    was.current = view.full;
    if (before === view.full) return;
    const t = view.tabs.find((x) => x.id === (view.full ?? before));
    // Leaving the page ends full screen too, and the pane is then hidden: not given the keys.
    if (visible && t?.host?.el.isConnected === true) t.host.focus();
    setSaid(
      view.full !== null && t !== undefined
        ? `${t.label} on ${t.machineAlias}, full screen. The exit button is at the top right.`
        : 'Full screen ended.',
    );
  }, [view.full, view.tabs, visible]);

  const enter = (tab: Tab) => {
    // In the click's own task: the browser asks for a user activation.
    if (section.current !== null) void layer.enter(section.current);
    workspace.maximize(tab.id);
  };
  const exit = () => {
    workspace.restore();
    void layer.exit();
  };

  const { shared } = useSharing();
  useEffect(() => {
    workspace.reconcileShares(shared);
  }, [shared, workspace]);
  useEffect(() => watchPress((p) => workspace.hold(p, 'press')), [workspace]);

  const shown = new Set(workspace.shownPanes());
  const isShown = (id: string): boolean => shown.has(id);
  const beside = useBeside(setSaid);
  const slots = useMemo(() => [...view.tabs].sort((a, b) => a.seq - b.seq), [view.tabs]);
  const known = useRef(new Map<string, Tab>());
  for (const t of view.tabs) known.current.set(t.id, t);

  const [line, setLine] = useState<KeysLine | null>(null);
  useEffect(() => {
    if (line === null) return;
    const t = setTimeout(() => setLine(null), KEYS_LINE_MS);
    return () => clearTimeout(t);
  }, [line]);

  // A frame has the keys only by the dashboard's act: one found with them otherwise loses them and
  // the user is told;
  // an app's third time in 10 minutes closes its tab.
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
      userField: () => {
        workspace.dropKeys();
        dropWaitingGive();
      },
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
        // Lem cannot stop a frame taking the keys (inert does not, on Chromium and WebKit), so its
        // tab is closed.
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
    // A terminal's word that its window took or lost the keys: the
    // guard reads at once and arms it again only if it gave it
    // them.
    for (const t of slots) if (t.idle === null) t.host.onKeys = (has) => guard.keys(t.id, has);
  });
  const guarded: GuardFrame[] = slots.flatMap((t) =>
    t.idle === null
      ? [
          {
            id: t.id,
            el: t.host.el,
            kind: t.ref.kind,
            shown: visible && isShown(t.id) && !frameAway(t),
          },
        ]
      : [],
  );
  // Read before the browser paints the change: a key pressed between the paint and a passive effect
  // would not be hushed.
  const autoSeen = useRef(workspace.autoMark);
  useLayoutEffect(() => {
    const mark = workspace.autoMark;
    const auto = mark !== autoSeen.current;
    autoSeen.current = mark;
    guard.setFrames(guarded, { auto });
    // A frame left before its page was up is not given the keys when it is: the user has them
    // elsewhere by then.
    for (const t of slots)
      if (t.idle === null && guarded.some((f) => f.id === t.id && !f.shown)) dropWaitingGive(t.host);
  });
  // The guard follows a reloaded frame at once, or it takes the next give to it for an unknown
  // frame's grab.
  useEffect(() => {
    const stops = slots.flatMap((t) =>
      t.idle === null ? [t.host.onElement((el, was) => guard.swap(was, el))] : [],
    );
    return () => stops.forEach((stop) => stop());
  }, [guard, slots]);
  useEffect(() => {
    const id = workspace.wantsKeys();
    const t = id === null ? undefined : view.tabs.find((x) => x.id === id);
    if (t?.idle === null && t.host.el.isConnected && visible && isShown(t.id)) {
      giveTab(t, () => workspace.gaveKeys());
    }
  });
  const keys = useSyncExternalStore(guard.subscribe, () => guard.holder);
  const granted = useSyncExternalStore(guard.subscribe, () => guard.granted);
  const [prefs] = useViewPrefs();
  const flush = edgeToEdge(prefs);
  const alone = view.full ?? (narrow ? view.tiles?.selected : undefined);
  const below = useOverhang();
  // The browser's rules hold what it has full screen to the screen, with no toolbar over it.
  const over = browserFull ? 0 : below;
  const backdrop = useBackdrop(view.tabs.find((t) => t.id === alone) ?? null);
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
              'fixed inset-0 z-40 gap-0 bg-background',
              'pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]',
            )
          : !flush && 'md:gap-1.5',
        visible ? '' : 'hidden',
      )}
      style={{
        backgroundColor: backdrop,
        ...(full && { bottom: -over, paddingBottom: `calc(${over}px + env(safe-area-inset-bottom))` }),
        ...(full &&
          kb !== null && { top: kb.top, height: kb.height + over, bottom: 'auto', paddingBottom: over }),
      }}
      aria-label="Workspace"
      aria-keyshortcuts="Control+Shift+Space"
      data-full={full ? (browserFull ? 'browser' : 'page') : undefined}
      data-panes="tiling"
      data-layout={view.layout}
      data-typing={typing && !full ? 'true' : undefined}
    >
      {/* Not after the panes, which cut what reaches below them where anything follows (Tiling). */}
      {!browserFull && <ToolbarColour colour={backdrop} />}
      {full && (
        <FullBar
          tab={fullTab}
          onExit={exit}
          onKeys={() => {
            if (fullTab.idle === null) giveTab(fullTab, () => workspace.gaveKeys());
          }}
        />
      )}
      <p role="status" className="sr-only">
        {said}
      </p>
      {LIST_MOUNT === 'toolbar' && !full && !prefs.focus && !narrow && <WorkspaceList mount="toolbar" />}
      {view.notice !== null && !full && (
        <Alert
          variant="warning"
          data-testid="workspace-notice"
          className={cn('py-2 lg:items-center', noticeRoom(flush))}
        >
          <AlertRow
            actions={
              <Button size="sm" variant="ghost" onClick={() => workspace.dismissNotice()}>
                Dismiss
              </Button>
            }
          >
            {view.notice}
          </AlertRow>
        </Alert>
      )}
      {!full && <RefusedWrite flush={flush} />}
      {status === 'unsaved' && without !== 'failed' && !full && (
        <p
          className={cn(
            'flex shrink-0 items-center gap-1 self-end px-1 text-xs text-muted-foreground',
            flush ? 'p-1' : 'max-md:p-1',
          )}
          data-testid="workspace-unsaved"
        >
          <CloudSlashIcon className="size-3.5" aria-hidden="true" />
          Not saved
        </p>
      )}
      <div className="relative">
        <KeysLineView line={full ? null : line} />
      </div>
      {slots.map((t) => (
        <TabSignalKeeper key={`signals-${t.id}`} tab={t} active={visible && isShown(t.id) && keys === t.id} />
      ))}
      {view.tiles.current === null ? (
        without !== null && <NoWorkspaces why={without} />
      ) : (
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
      )}
      {full && kb === null && <Reminder className="m-1.5" />}
    </section>
  );
}
