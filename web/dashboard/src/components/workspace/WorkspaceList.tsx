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
 * The workspace list (ADR-0015 §3.5, "the workspace strip"): every
 * workspace in order, its label and a small picture of its layout, the
 * current one marked, then New workspace. One component, mounted where
 * workspace-list-mount.ts says: in the sidebar (a column), as tabs above the
 * panes (a row), or, the sidebar hidden, as a strip of numbers. In every
 * mount an entry switches on a click, takes a pane dropped on it (the panes'
 * drag, tiling/drag.ts), is dragged to reorder, and has Rename… and Close in
 * its menu. An entry whose workspace holds a terminal that needs the user
 * (its bell, or blocked, done or failed while not looked at) has the
 * attention dot (TabSignals.tsx), so a pane not shown is not missed.
 *
 * Reordering is a drag like every other (§5.2): pointer capture on the
 * entry, every slot without the pointer from the press, the cover from the
 * first move (Tiling draws it), the document held back (hold 'drag').
 */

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
import { MenuButton, type MenuItem } from '@/components/ui/menu';
import { navigate, WORKSPACES_PATH } from '@/lib/router';
import { cn } from '@/lib/utils';
import { MAX_WORKSPACES, panesOf, type Item } from '@/runtime/layout/model';
import { tile } from '@/runtime/layout/tile';
import type { Tab } from '@/runtime/workspace';
import { useAttention } from './TabSignals';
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

/** A workspace's label (§3.5): its name, else its first pane's name and
 * "+n" for the rest, else New workspace. */
export function workspaceLabel(w: Item, tabs: readonly Tab[]): string {
  if (w.name !== undefined && w.name !== '') return w.name;
  const ps = panesOf(w.root);
  const first = ps[0];
  if (first === undefined) return 'New workspace';
  const name = tabs.find((t) => t.id === first)?.label ?? 'Pane';
  return ps.length > 1 ? `${name} +${ps.length - 1}` : name;
}

/** A small picture of a workspace's layout. */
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

/** Rename… and Close's dialogs, and the menu that opens them. */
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
        label: n === 1 ? 'Close all panes' : 'Close workspace…',
        icon: <XIcon aria-hidden="true" />,
        onSelect: () => (n === 1 ? void workspace.closeWorkspace(w.id) : setClosing(w)),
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
                autoFocus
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

/** An entry's reorder drag: the index it would land at, while one is under way. */
interface Reorder {
  id: string;
  to: number;
}

/** The attention dot of an entry whose workspace holds a terminal that needs the user. */
function EntryAttention({ tabs, strip }: { tabs: readonly Tab[]; strip: boolean }) {
  if (!useAttention(tabs)) return null;
  return (
    <span
      className={cn('inline-flex shrink-0', strip && 'pointer-events-none absolute top-0.5 right-0.5')}
      data-testid="ws-attention"
      title="Needs attention"
    >
      <span aria-hidden="true" className="size-2 rounded-full bg-amber-500 ring-2 ring-amber-200" />
      <span className="sr-only">, needs attention</span>
    </span>
  );
}

export function WorkspaceList({ mount, className }: { mount: ListMount; className?: string }) {
  const { workspace } = useLem();
  const view = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot);
  const t = view.tiles;
  const drop = useDropWorkspace();
  const { itemsFor, dialogs } = useEntryMenu();
  const [reorder, setReorder] = useState<Reorder | null>(null);
  const list = useRef<HTMLOListElement>(null);
  // The reorder under way from this list: given up if the list goes.
  const gesture = useRef<(() => void) | null>(null);
  useEffect(() => () => gesture.current?.(), []);
  if (t === null) return null;
  const n = t.workspaces.length;
  const row = mount === 'toolbar';
  const go = (id: string) => {
    workspace.switchTo(id);
    navigate(WORKSPACES_PATH);
  };
  // Where a drag along the list would put the entry: before the first entry
  // whose middle is past the pointer.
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
          const current = w.id === t.current.id;
          const count = panesOf(w.root).length;
          const name = `${label}, workspace ${i + 1} of ${n}, ${count === 1 ? '1 pane' : `${count} panes`}`;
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
              <button
                type="button"
                className={cn(
                  'flex min-w-0 flex-1 items-center gap-2 rounded-md text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  mount === 'strip' ? 'size-8 justify-center font-mono text-xs' : 'px-2 py-1.5',
                )}
                aria-label={name}
                aria-current={current ? 'true' : undefined}
                title={mount === 'strip' ? label : undefined}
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
                  </>
                )}
              </button>
              <EntryAttention
                tabs={tabs.filter((x) => panesOf(w.root).includes(x.id))}
                strip={mount === 'strip'}
              />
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
