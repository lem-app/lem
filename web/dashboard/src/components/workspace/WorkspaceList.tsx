// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import {
  DotsThreeIcon,
  PlusIcon,
  PencilSimpleIcon,
  XIcon,
  ArrowUpIcon,
  ArrowDownIcon,
} from '@phosphor-icons/react';
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { useLem } from '@/app-context';
import { Button } from '@/components/ui/button';
import { FieldError, Input, Label } from '@/components/ui/card';
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { MenuButton, menusSettled, type MenuItem } from '@/components/ui/menu';
import { navigate, useRoute, WORKSPACES_PATH } from '@/lib/router';
import { cn } from '@/lib/utils';
import { MAX_WORKSPACES, panesOf, type Item } from '@/runtime/layout/model';
import { tile } from '@/runtime/layout/tile';
import { isSuspended, livePanes, type OpenTiles, type Tab } from '@/runtime/workspace';
import { SUSPENDED_TEXT } from './conn';
import { AttentionDot, NEEDS_YOU, useAttention } from './TabSignals';
import {
  DRAG_START,
  capture,
  captureMarks,
  setDragPhase,
  startsGesture,
  takeKeys,
  track,
  useDropWorkspace,
} from './tiling/drag';

export type ListMount = 'sidebar' | 'toolbar' | 'strip';

export function workspaceLabel(w: Item, tabs: readonly Tab[]): string {
  if (w.name !== undefined && w.name !== '') return w.name;
  const ps = panesOf(w.root);
  const first = ps[0];
  if (first === undefined) return 'New workspace';
  const name = tabs.find((t) => t.id === first)?.label ?? 'Pane';
  return ps.length > 1 ? `${name} +${ps.length - 1}` : name;
}

/** The way to where a pane is live. */
export function useGoTo(paneId: string, liveIn: Item): { name: string; label: string; run: () => void } {
  const { workspace } = useLem();
  const tabs = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.tabs);
  const name = workspaceLabel(liveIn, tabs);
  return {
    name,
    label: `Go to ${name}`,
    run: () => {
      if (menusSettled()) workspace.show(paneId);
    },
  };
}

// A workspace with a pane that will connect anew when shown: said in words, where its name is.
export function hasSuspended(w: Item, tabs: readonly Tab[], live: OpenTiles['live']): boolean {
  const ids = livePanes(w, live);
  return tabs.some((t) => ids.includes(t.id) && isSuspended(t));
}

export function Thumb({ w, current, className }: { w: Item; current: boolean; className?: string }) {
  const { tiles } = tile(w.root, { x: 0, y: 0, w: 28, h: 18 }, 2);
  return (
    <span aria-hidden="true" className={cn('relative inline-block h-[18px] w-7 shrink-0', className)}>
      {tiles.map((t) => (
        <span
          key={t.index}
          className={cn(
            'absolute rounded-[2px]',
            t.key === '' ? 'border border-dashed border-input' : current ? 'bg-brand/70' : 'bg-input',
          )}
          style={{ left: t.rect.x, top: t.rect.y, width: t.rect.w, height: t.rect.h }}
        />
      ))}
    </span>
  );
}

const bytes = (s: string): number => new TextEncoder().encode(s).length;

function useEntryMenu(): {
  itemsFor: (w: Item, i: number, n: number, mount: ListMount) => MenuItem[];
  dialogs: ReactNode;
} {
  const { workspace } = useLem();
  const tabs = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.tabs);
  const [renaming, setRenaming] = useState<Item | null>(null);
  const [closing, setClosing] = useState<Item | null>(null);
  const [name, setName] = useState('');
  const [refused, setRefused] = useState(false);
  const itemsFor = (w: Item, i: number, n: number, mount: ListMount): MenuItem[] => {
    const row = mount === 'toolbar';
    const asks = panesOf(w.root).length > 0;
    return [
      {
        label: 'Rename…',
        icon: <PencilSimpleIcon aria-hidden="true" />,
        onSelect: () => {
          setName(w.name ?? '');
          setRefused(false);
          setRenaming(w);
        },
      },
      ...(i > 0
        ? [
            {
              label: row ? 'Move left' : 'Move up',
              icon: <ArrowUpIcon aria-hidden="true" />,
              onSelect: () => void workspace.moveWorkspace(w.id, i - 1),
            },
          ]
        : []),
      ...(i < n - 1
        ? [
            {
              label: row ? 'Move right' : 'Move down',
              icon: <ArrowDownIcon aria-hidden="true" />,
              onSelect: () => void workspace.moveWorkspace(w.id, i + 1),
            },
          ]
        : []),
      {
        label: asks ? 'Close workspace…' : 'Close workspace',
        icon: <XIcon aria-hidden="true" />,
        onSelect: () => (asks ? setClosing(w) : void workspace.closeWorkspace(w.id)),
      },
    ];
  };
  const count = closing === null ? 0 : panesOf(closing.root).length;
  const dialogs = (
    <>
      <Dialog
        open={renaming !== null}
        onOpenChange={(o) => !o && setRenaming(null)}
        size="sm"
        data-testid="rename-workspace"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (renaming === null) return;
            if (workspace.renameWorkspace(renaming.id, name) !== null) {
              setRefused(true);
              return;
            }
            setRenaming(null);
          }}
        >
          <DialogHeader>
            <DialogTitle>Rename workspace</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="workspace-name">Name</Label>
              <Input
                id="workspace-name"
                value={name}
                placeholder={renaming === null ? '' : workspaceLabel({ ...renaming, name: '' }, tabs)}
                onChange={(e) => {
                  setName(e.target.value);
                  setRefused(false);
                }}
                aria-invalid={refused || bytes(name.trim()) > 32 ? 'true' : undefined}
                data-autofocus
              />
              {(refused || bytes(name.trim()) > 32) && <FieldError>At most 32 bytes.</FieldError>}
            </div>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setRenaming(null)}>
              Cancel
            </Button>
            <Button type="submit" disabled={bytes(name.trim()) > 32}>
              Save
            </Button>
          </DialogFooter>
        </form>
      </Dialog>
      <Dialog
        open={closing !== null}
        onOpenChange={(o) => !o && setClosing(null)}
        size="sm"
        data-testid="close-workspace"
      >
        <DialogHeader>
          <DialogTitle>Close {closing === null ? '' : workspaceLabel(closing, tabs)}?</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <p className="text-sm text-muted-foreground">
            {count === 1 ? 'Its pane closes.' : `Its ${count} panes close.`} Closing a pane does not stop what
            runs in it.
          </p>
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={() => setClosing(null)}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={() => {
              if (closing !== null) workspace.closeWorkspace(closing.id);
              setClosing(null);
            }}
          >
            Close workspace
          </Button>
        </DialogFooter>
      </Dialog>
    </>
  );
  return { itemsFor, dialogs };
}

// In place, from a double click on the name: Enter keeps, Esc or an empty name keeps the old one.
// The same path and limit as Rename….
function NameField({
  w,
  placeholder,
  done,
}: {
  w: Item;
  placeholder: string;
  done: (keys: boolean) => void;
}) {
  const { workspace } = useLem();
  // Enter and Esc have decided: the blur as the field goes is not a second decision.
  const ended = useRef(false);
  const [name, setName] = useState(w.name ?? '');
  const [refused, setRefused] = useState(false);
  const over = refused || bytes(name.trim()) > 32;
  const keep = (): boolean => {
    if (name.trim() === '') return true;
    if (bytes(name.trim()) > 32 || workspace.renameWorkspace(w.id, name) !== null) {
      setRefused(true);
      return false;
    }
    return true;
  };
  return (
    <span data-no-drag="" className="flex min-w-0 flex-1 flex-col gap-1 px-1 py-0.5">
      <Input
        className="h-7 px-1.5 max-md:text-base md:text-sm"
        aria-label="Workspace name"
        value={name}
        placeholder={placeholder}
        autoFocus
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => {
          setName(e.target.value);
          setRefused(false);
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') {
            e.preventDefault();
            ended.current = true;
            done(true);
          } else if (e.key === 'Enter') {
            e.preventDefault();
            if (!keep()) return;
            ended.current = true;
            done(true);
          }
        }}
        // Leaving the field keeps a name that fits, as Enter does.
        onBlur={() => {
          if (ended.current) return;
          if (!over && name.trim() !== '') workspace.renameWorkspace(w.id, name);
          done(false);
        }}
        aria-invalid={over ? 'true' : undefined}
      />
      {over && <FieldError>At most 32 bytes.</FieldError>}
    </span>
  );
}

interface Reorder {
  id: string;
  to: number;
}

export function WorkspaceList({ mount, className }: { mount: ListMount; className?: string }) {
  const { workspace } = useLem();
  const view = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot);
  const t = view.tiles;
  const onView = useRoute().name === 'workspace';
  const drop = useDropWorkspace();
  const { itemsFor, dialogs } = useEntryMenu();
  const [reorder, setReorder] = useState<Reorder | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const list = useRef<HTMLOListElement>(null);
  // The keys go back to the entry once it is drawn again in the field's place.
  const refocus = useRef<string | null>(null);
  useEffect(() => {
    if (editing !== null || refocus.current === null) return;
    list.current?.querySelector<HTMLElement>(`[data-ws-entry="${refocus.current}"] > button`)?.focus();
    refocus.current = null;
  }, [editing]);
  const gesture = useRef<(() => void) | null>(null);
  useEffect(() => () => gesture.current?.(), []);
  const attention = useAttention(
    (t?.workspaces ?? []).map((w) => {
      const ids = t === null ? [] : livePanes(w, t.live);
      return view.tabs.filter((x) => ids.includes(x.id));
    }),
  );
  if (t === null) return null;
  const n = t.workspaces.length;
  const row = mount === 'toolbar';
  const go = (id: string) => {
    workspace.switchTo(id);
    navigate(WORKSPACES_PATH);
  };
  const indexAt = (x: number, y: number): number => {
    const els = list.current?.querySelectorAll<HTMLElement>('[data-ws-entry]') ?? [];
    let i = 0;
    for (const el of els) {
      const r = el.getBoundingClientRect();
      if (row ? x > r.left + r.width / 2 : y > r.top + r.height / 2) i++;
    }
    return i;
  };
  const press = (e: ReactPointerEvent<HTMLElement>, w: Item, i: number) => {
    if (!startsGesture(e) || (e.target as Element).closest('[data-no-drag]') !== null) return;
    capture(e.currentTarget, e.pointerId);
    const x0 = e.clientX;
    const y0 = e.clientY;
    let moving = false;
    let to = i;
    gesture.current = track(e.pointerId, {
      hold: (on) => workspace.hold(on, 'drag'),
      move: (m) => {
        if (!moving && Math.hypot(m.clientX - x0, m.clientY - y0) <= DRAG_START) return;
        if (!moving) {
          setDragPhase('move');
          takeKeys(document.querySelector('section[aria-label="Workspace"]'));
        }
        moving = true;
        const at = indexAt(m.clientX, m.clientY);
        to = at > i ? at - 1 : at;
        setReorder({ id: w.id, to });
      },
      end: (apply) => {
        setReorder(null);
        if (!apply) return;
        if (!moving) go(w.id);
        else if (to !== i) workspace.moveWorkspace(w.id, to);
      },
    });
  };
  const tabs = view.tabs;
  return (
    <div
      className={cn('flex min-w-0', row ? 'items-center gap-1' : 'flex-col gap-0.5', className)}
      data-testid={`workspace-list-${mount}`}
    >
      <ol
        ref={list}
        className={cn('flex min-w-0', row ? 'items-center gap-1 overflow-x-auto' : 'flex-col gap-0.5')}
        aria-label="Workspaces"
      >
        {t.workspaces.map((w, i) => {
          const label = workspaceLabel(w, tabs);
          const current = onView && w.id === t.current?.id;
          const count = panesOf(w.root).length;
          const needs = attention[i] === true;
          const suspended = hasSuspended(w, tabs, t.live);
          const name = `${label}, workspace ${i + 1} of ${n}, ${count === 1 ? '1 pane' : `${count} panes`}${suspended ? `, ${SUSPENDED_TEXT.title}` : ''}${needs ? NEEDS_YOU : ''}`;
          const target = drop === w.id;
          const dragged = reorder?.id === w.id;
          const line = reorder !== null && !dragged && reorder.to === i;
          return (
            <li
              key={w.id}
              className={cn(
                'group relative flex min-w-0 touch-none items-center rounded-md',
                mount === 'strip' ? 'justify-center' : 'gap-1.5',
                current ? 'bg-muted text-foreground' : 'text-secondary-foreground hover:bg-muted/60',
                target && 'ring-2 ring-brand ring-inset',
                dragged && 'opacity-60',
              )}
              data-ws-entry={w.id}
              data-ws-drop={w.id}
              data-current={current ? 'true' : undefined}
              onPointerDown={(e) => press(e, w, i)}
              // The first click has switched already: no click waits to learn whether a second comes.
              onDoubleClick={(e) => {
                if (mount !== 'strip' && (e.target as Element).closest('[data-no-drag]') === null)
                  setEditing(w.id);
              }}
              {...captureMarks}
            >
              {line && (
                <span
                  aria-hidden="true"
                  className={cn(
                    'absolute bg-brand',
                    row ? 'inset-y-1 -left-1 w-0.5' : 'inset-x-1 -top-0.5 h-0.5',
                  )}
                />
              )}
              {editing === w.id ? (
                <NameField
                  w={w}
                  placeholder={workspaceLabel({ ...w, name: '' }, tabs)}
                  done={(keys) => {
                    if (keys) refocus.current = w.id;
                    setEditing(null);
                  }}
                />
              ) : (
                <button
                  type="button"
                  className={cn(
                    'flex min-w-0 flex-1 items-center gap-2 rounded-md text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    mount === 'strip' ? 'size-8 justify-center font-mono text-xs' : 'px-2 py-1.5',
                  )}
                  aria-label={name}
                  aria-current={current ? 'true' : undefined}
                  title={
                    mount === 'strip' ? (suspended ? `${label}, ${SUSPENDED_TEXT.title}` : label) : undefined
                  }
                  // The press is the entry's (a click or a drag): the keyboard's Enter clicks.
                  onClick={(e) => {
                    if (e.detail === 0) go(w.id);
                  }}
                >
                  {mount === 'strip' ? (
                    i + 1
                  ) : (
                    <>
                      <Thumb w={w} current={current} />
                      <span className="truncate">{label}</span>
                      {suspended && (
                        <span
                          className="ml-auto shrink-0 text-xs font-normal text-muted-foreground"
                          data-testid="workspace-suspended"
                        >
                          {SUSPENDED_TEXT.title}
                        </span>
                      )}
                    </>
                  )}
                </button>
              )}
              {needs && (
                <AttentionDot
                  className={cn(mount === 'strip' && 'pointer-events-none absolute top-1 right-1')}
                />
              )}
              {mount !== 'strip' && (
                <span data-no-drag="" className="shrink-0">
                  <MenuButton
                    size="xs"
                    variant="ghost"
                    className={cn(
                      'h-6 px-1',
                      !current &&
                        'opacity-0 group-hover:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100',
                    )}
                    aria-label={`Workspace menu: ${label}`}
                    menuLabel={`Workspace: ${label}`}
                    items={itemsFor(w, i, n, mount)}
                  >
                    <DotsThreeIcon aria-hidden="true" />
                  </MenuButton>
                </span>
              )}
            </li>
          );
        })}
      </ol>
      <Button
        size={mount === 'strip' ? 'icon-sm' : 'xs'}
        variant="ghost"
        className={cn(mount === 'sidebar' && 'justify-start px-2')}
        aria-label="New workspace"
        title={
          n >= MAX_WORKSPACES
            ? `${MAX_WORKSPACES} workspaces is the most. Close one to make room.`
            : 'New workspace'
        }
        disabled={n >= MAX_WORKSPACES}
        onClick={() => {
          if (workspace.newWorkspace() === null) navigate(WORKSPACES_PATH);
        }}
      >
        <PlusIcon aria-hidden="true" />
        {mount === 'sidebar' && 'New workspace'}
      </Button>
      {dialogs}
    </div>
  );
}
