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
 * SPIKE (ADR-0015 step 3, design screenshots only; never merged): the
 * visible tiling layer drawn from the step-2 model with ops.ts, in three
 * variants chosen by localStorage['lem-spike-variant'] (a, b or c):
 *
 *   a  the workspace strip as tabs above the panes; a full header bar with
 *      Split right, Split down, Zoom and Close as buttons; the empty pane
 *      offers the resources list.
 *   b  the workspace strip as a list at the left with a thumbnail of each
 *      layout; a slim header line, its actions in a menu; the empty pane
 *      offers a search field and a flat list.
 *   c  the workspace strip as a status line at the bottom (tmux's place);
 *      a header that shows its controls on hover or when selected; the
 *      empty pane offers two buttons.
 *
 * The layout is local to the page (not synced): enough to picture it.
 */

import {
  AppWindowIcon,
  ArrowsInSimpleIcon,
  ArrowsOutSimpleIcon,
  CaretDownIcon,
  CaretLeftIcon,
  CaretRightIcon,
  CheckIcon,
  DotsThreeIcon,
  MagnifyingGlassIcon,
  PencilSimpleIcon,
  PlusIcon,
  SquareSplitHorizontalIcon,
  SquareSplitVerticalIcon,
  TerminalWindowIcon,
  XIcon,
} from '@phosphor-icons/react';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { useLem } from '@/app-context';
import { Dot } from '@/components/brand';
import { useDialogs } from '@/components/dialogs/controller';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/card';
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { MenuButton, type MenuItem } from '@/components/ui/menu';
import type { InventoryItem, MachineSummary } from '@/api/types';
import { openInWorkspace } from '@/lib/open-resource';
import { cn } from '@/lib/utils';
import { freshId, leaf, leaves, panesOf, type Dir, type Item, type Layout, type PaneDoc, type TreeNode } from '@/runtime/layout/model';
import {
  canSplit,
  closeEmpty,
  closePane,
  closeWorkspace,
  createWorkspace,
  openPane,
  renameWorkspace,
  resizeSplit,
  splitPane,
  type Side,
} from '@/runtime/layout/ops';
import type { Tab } from '@/runtime/workspace';
import { chipTone, connecting, statusLabel, tone, useConn } from './conn';
import { FrameSlot, PaneState } from './Panes';
import { ResourceGroups, emptyText, useOpenIds, useResourceGroups } from './ResourceList';

export type Variant = 'a' | 'b' | 'c';

export function spikeVariant(): Variant {
  const v = typeof localStorage === 'undefined' ? null : localStorage.getItem('lem-spike-variant');
  return v === 'b' || v === 'c' ? v : 'a';
}

// ---- state -------------------------------------------------------------

interface State {
  l: Layout;
  current: string;
  /** The selected pane: a pane ID, or '' for the empty pane. */
  selected: string | null;
  /** Zoomed pane per workspace. */
  zoom: Record<string, string>;
}

const taken = (l: Layout) => new Set([...l.workspaces.map((w) => w.id), ...l.panes.map((p) => p.id)]);
let seed = 0;
const newId = (l: Layout) => freshId(`spike-${Date.now()}-${seed++}`, taken(l));

function docOf(t: Tab): PaneDoc {
  return t.ref.kind === 'app'
    ? { id: t.id, machine_id: t.machineId, kind: 'app', ref: t.ref.id }
    : { id: t.id, machine_id: t.machineId, kind: 'terminal', ref: t.ref.id };
}

export interface Tiling {
  st: State;
  ws: Item;
  shown: ReadonlySet<string>;
  selectedLeaf: string | null;
  tabOf: (id: string) => Tab | undefined;
  label: (w: Item) => string;
  select: (key: string | null) => void;
  switchTo: (id: string) => void;
  create: () => void;
  rename: (id: string, name: string) => void;
  closeWs: (id: string) => void;
  split: (key: string, side: Side) => void;
  close: (key: string) => void;
  zoom: (key: string | null) => void;
  resize: (path: number[], weights: number[]) => void;
}

export function useTiling(tabs: readonly Tab[], narrow: boolean): Tiling {
  const { workspace } = useLem();
  const [st, setSt] = useState<State>(() => {
    const id = freshId('spike-first', new Set());
    return { l: { workspaces: [{ id, root: leaf(null) }], panes: [] }, current: id, selected: '', zoom: {} };
  });
  // New tabs go where §4.7 says: the current workspace's empty pane, else a
  // new workspace after it. Tabs closed elsewhere leave their pane.
  useEffect(() => {
    setSt((s) => {
      let { l, current, selected } = s;
      let changed = false;
      for (const t of tabs) {
        if (t.guest !== undefined || l.panes.some((p) => p.id === t.id)) continue;
        const r = openPane(l, docOf(t), current, newId(l));
        if (!r.ok) continue;
        l = r.layout;
        current = r.workspace;
        selected = r.pane;
        changed = true;
      }
      for (const p of l.panes) {
        if (tabs.some((t) => t.id === p.id)) continue;
        const r = closePane(l, p.id);
        if (r.ok) {
          l = r.layout;
          changed = true;
        }
      }
      if (!changed) return s;
      if (!l.workspaces.some((w) => w.id === current)) current = l.workspaces[0]?.id ?? current;
      return { ...s, l, current, selected };
    });
  }, [tabs]);

  const ws = st.l.workspaces.find((w) => w.id === st.current) ?? st.l.workspaces[0] ?? { id: '', root: leaf(null) };
  const tabOf = (id: string) => tabs.find((t) => t.id === id);
  const keys = leaves(ws.root).map((x) => x.pane ?? '');
  const selectedLeaf = st.selected !== null && keys.includes(st.selected) ? st.selected : (keys[0] ?? null);
  const zoomed = st.zoom[ws.id];
  const shownKeys = narrow ? (selectedLeaf === null ? [] : [selectedLeaf]) : zoomed !== undefined ? [zoomed] : keys;
  const shown = new Set(shownKeys.filter((k) => k !== ''));

  const edit = (f: (s: State) => State) => setSt(f);
  return {
    st,
    ws,
    shown,
    selectedLeaf,
    tabOf,
    label: (w) => {
      if (w.name !== undefined) return w.name;
      const ps = panesOf(w.root);
      const first = ps[0];
      if (first === undefined) return 'New workspace';
      const name = tabOf(first)?.label ?? '…';
      return ps.length > 1 ? `${name} +${ps.length - 1}` : name;
    },
    select: (key) => edit((s) => ({ ...s, selected: key })),
    switchTo: (id) => edit((s) => ({ ...s, current: id, selected: null })),
    create: () =>
      edit((s) => {
        const id = newId(s.l);
        const r = createWorkspace(s.l, id, s.current);
        return r.ok ? { ...s, l: r.layout, current: id, selected: '' } : s;
      }),
    rename: (id, name) =>
      edit((s) => {
        const r = renameWorkspace(s.l, id, name.trim());
        return r.ok ? { ...s, l: r.layout } : s;
      }),
    closeWs: (id) => {
      const w = st.l.workspaces.find((x) => x.id === id);
      const gone = w === undefined ? [] : panesOf(w.root);
      edit((s) => {
        const i = s.l.workspaces.findIndex((x) => x.id === id);
        const r = closeWorkspace(s.l, id);
        if (!r.ok) return s;
        const next = r.layout.workspaces[Math.max(0, Math.min(i, r.layout.workspaces.length - 1))];
        return { ...s, l: r.layout, current: s.current === id ? (next?.id ?? s.current) : s.current, selected: null };
      });
      for (const p of gone) workspace.close(p);
    },
    split: (key, side) =>
      edit((s) => {
        const r = splitPane(s.l, key, side);
        const z = { ...s.zoom };
        delete z[s.current];
        return r.ok ? { ...s, l: r.layout, selected: '', zoom: z } : s;
      }),
    close: (key) => {
      if (key === '') {
        edit((s) => {
          const r = closeEmpty(s.l, s.current);
          return r.ok ? { ...s, l: r.layout, selected: null } : s;
        });
        return;
      }
      edit((s) => {
        const r = closePane(s.l, key);
        const z = { ...s.zoom };
        if (z[s.current] === key) delete z[s.current];
        return r.ok ? { ...s, l: r.layout, selected: null, zoom: z } : s;
      });
      workspace.close(key);
    },
    zoom: (key) =>
      edit((s) => {
        const z = { ...s.zoom };
        if (key === null) delete z[s.current];
        else z[s.current] = key;
        return { ...s, zoom: z, selected: key ?? s.selected };
      }),
    resize: (path, weights) =>
      edit((s) => {
        const r = resizeSplit(s.l, s.current, path, weights);
        return r.ok ? { ...s, l: r.layout } : s;
      }),
  };
}

// ---- geometry ----------------------------------------------------------

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
interface Placed {
  key: string;
  rect: Rect;
}
interface Sep {
  path: number[];
  index: number;
  dir: Dir;
  rect: Rect;
  /** The split's length along its direction, less its gaps. */
  total: number;
  weights: number[];
}

function place(n: TreeNode, r: Rect, gap: number, path: number[], out: Placed[], seps: Sep[]): void {
  if (n.kind === 'leaf') {
    out.push({ key: n.pane ?? '', rect: r });
    return;
  }
  const row = n.dir === 'row';
  const k = n.children.length;
  const total = (row ? r.w : r.h) - gap * (k - 1);
  const end = row ? r.x + r.w : r.y + r.h;
  let at = row ? r.x : r.y;
  n.children.forEach((c, i) => {
    const s = i === k - 1 ? end - at : Math.round((total * c.weight) / 10000);
    const cr = row ? { x: at, y: r.y, w: s, h: r.h } : { x: r.x, y: at, w: r.w, h: s };
    place(c, cr, gap, [...path, i], out, seps);
    at += s;
    if (i < k - 1) {
      seps.push({
        path,
        index: i,
        dir: n.dir,
        rect: row ? { x: at, y: r.y, w: gap, h: r.h } : { x: r.x, y: at, w: r.w, h: gap },
        total,
        weights: n.children.map((x) => x.weight),
      });
      at += gap;
    }
  });
}

const px = (r: Rect): CSSProperties => ({ left: r.x, top: r.y, width: r.w, height: r.h });

function useSize(el: RefObject<HTMLElement | null>): { w: number; h: number } {
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const e = el.current;
    if (e === null) return;
    const read = () => setSize({ w: e.clientWidth, h: e.clientHeight });
    read();
    const ro = new ResizeObserver(read);
    ro.observe(e);
    return () => ro.disconnect();
  }, [el]);
  return size;
}

// ---- pane header ---------------------------------------------------------

interface PaneActions {
  canSplit: boolean;
  zoomed: boolean;
  onSplit: (side: Side) => void;
  onZoom: () => void;
  onClose: () => void;
}

const kindIcon = (t: Tab) => (t.ref.kind === 'terminal' ? TerminalWindowIcon : AppWindowIcon);

function menuOf(a: PaneActions, extra: MenuItem[] = []): MenuItem[] {
  return [
    {
      label: 'Split right',
      icon: <SquareSplitHorizontalIcon aria-hidden="true" />,
      onSelect: () => a.onSplit('right'),
      disabled: !a.canSplit,
    },
    {
      label: 'Split down',
      icon: <SquareSplitVerticalIcon aria-hidden="true" />,
      onSelect: () => a.onSplit('bottom'),
      disabled: !a.canSplit,
    },
    {
      label: a.zoomed ? 'Unzoom' : 'Zoom',
      icon: a.zoomed ? <ArrowsInSimpleIcon aria-hidden="true" /> : <ArrowsOutSimpleIcon aria-hidden="true" />,
      onSelect: a.onZoom,
    },
    ...extra,
    { label: 'Close pane', icon: <XIcon aria-hidden="true" />, onSelect: a.onClose },
  ];
}

const moreItems: MenuItem[] = [
  { label: 'Move to workspace…', onSelect: () => {} },
  { label: 'Open in its own tab', onSelect: () => {} },
  { label: 'Rename…', icon: <PencilSimpleIcon aria-hidden="true" />, onSelect: () => {} },
  { label: 'Details', onSelect: () => {} },
];

function Chip({ tab, compact }: { tab: Tab; compact: boolean }) {
  const s = useConn(tab);
  const t = tone(s);
  if (compact) return <Dot tone={t} pulse={connecting(s)} />;
  return (
    <span
      className={cn(
        'inline-flex min-w-0 shrink-[8] items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium',
        chipTone[t],
      )}
    >
      <Dot tone={t} pulse={connecting(s)} />
      <span className="truncate">{statusLabel(s)}</span>
    </span>
  );
}

function HeaderTestIds({ tab }: { tab: Tab }) {
  // The runtime harness waits on tab-<id>'s data-status (lib/rt.ts open()).
  const s = useConn(tab);
  return <span hidden data-testid={`tab-${tab.ref.id}`} data-status={s.status} data-tab={tab.id} />;
}

function Header({
  variant,
  tab,
  width,
  selected,
  keyed,
  a,
  onSelect,
  style,
  narrow,
}: {
  variant: Variant;
  tab: Tab | null;
  width: number;
  selected: boolean;
  keyed: boolean;
  a: PaneActions;
  onSelect: () => void;
  style?: CSSProperties;
  narrow: boolean;
}) {
  const Icon = tab === null ? PlusIcon : kindIcon(tab);
  const name = tab === null ? 'Empty pane' : tab.label;
  // The chip's words from 540 px, the buttons' words from 760 px: the
  // names never give way to them.
  const wide = width >= 540;
  const roomy = width >= 760;
  const groupName = tab === null ? 'Empty pane' : `${tab.ref.kind === 'terminal' ? 'Terminal' : 'App'}: ${tab.label} on ${tab.machineAlias}`;
  const title = (
    <span className="flex min-w-0 items-center gap-1.5">
      <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="truncate">
        <span className={cn('font-medium', !selected && variant === 'c' && 'text-secondary-foreground')}>{name}</span>
        {tab !== null && <span className="text-muted-foreground"> on {tab.machineAlias}</span>}
      </span>
    </span>
  );
  const select = (e: ReactPointerEvent) => {
    if ((e.target as HTMLElement).closest('button') === null) onSelect();
  };
  if (variant === 'a') {
    return (
      <div
        role="group"
        aria-label={groupName}
        className={cn(
          'absolute flex items-center gap-2 rounded-t-xl border border-b-0 bg-surface px-2 text-xs',
          keyed ? 'border-brand' : selected ? 'border-input' : 'border-border',
          !selected && 'bg-subtle',
        )}
        style={style}
        onPointerDown={select}
        data-testid="pane-head"
        data-selected={selected ? 'true' : undefined}
      >
        {tab !== null && <HeaderTestIds tab={tab} />}
        {title}
        {tab !== null && <Chip tab={tab} compact={!wide} />}
        <span className="ml-auto flex shrink-0 items-center gap-0.5">
          {!narrow && (
            <>
              <Button size="xs" variant="ghost" aria-label="Split right" title="Split right" disabled={!a.canSplit} onClick={() => a.onSplit('right')}>
                <SquareSplitHorizontalIcon aria-hidden="true" />
                {roomy && 'Split right'}
              </Button>
              <Button size="xs" variant="ghost" aria-label="Split down" title="Split down" disabled={!a.canSplit} onClick={() => a.onSplit('bottom')}>
                <SquareSplitVerticalIcon aria-hidden="true" />
                {roomy && 'Split down'}
              </Button>
              {tab !== null && (
                <Button size="xs" variant="ghost" aria-label={a.zoomed ? 'Unzoom' : 'Zoom'} title={a.zoomed ? 'Unzoom' : 'Zoom'} onClick={a.onZoom}>
                  {a.zoomed ? <ArrowsInSimpleIcon aria-hidden="true" /> : <ArrowsOutSimpleIcon aria-hidden="true" />}
                  {roomy && (a.zoomed ? 'Unzoom' : 'Zoom')}
                </Button>
              )}
            </>
          )}
          {tab !== null && (
            <MenuButton size="xs" variant="ghost" aria-label={`More: ${name}`} menuLabel={`More: ${name}`} items={narrow ? menuOf(a, moreItems) : moreItems}>
              <DotsThreeIcon aria-hidden="true" />
            </MenuButton>
          )}
          <Button size="xs" variant="ghost" aria-label="Close pane" title="Close pane" onClick={a.onClose}>
            <XIcon aria-hidden="true" />
          </Button>
        </span>
      </div>
    );
  }
  if (variant === 'b') {
    return (
      <div
        role="group"
        aria-label={groupName}
        className={cn(
          'absolute flex items-center gap-1.5 px-1 text-[11px]',
          selected ? 'text-foreground' : 'text-secondary-foreground',
        )}
        style={style}
        onPointerDown={select}
        data-testid="pane-head"
        data-selected={selected ? 'true' : undefined}
      >
        {tab !== null && <HeaderTestIds tab={tab} />}
        <span className={cn('h-3 w-0.5 shrink-0 rounded-full', keyed ? 'bg-brand' : selected ? 'bg-input' : 'bg-transparent')} aria-hidden="true" />
        {tab !== null && <Chip tab={tab} compact />}
        {title}
        <span className="ml-auto flex shrink-0 items-center">
          {tab !== null && (
            <button
              type="button"
              className="grid size-5 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
              aria-label={a.zoomed ? 'Unzoom' : 'Zoom'}
              title={a.zoomed ? 'Unzoom' : 'Zoom'}
              onClick={a.onZoom}
            >
              {a.zoomed ? <ArrowsInSimpleIcon className="size-3.5" aria-hidden="true" /> : <ArrowsOutSimpleIcon className="size-3.5" aria-hidden="true" />}
            </button>
          )}
          <MenuButton
            size="xs"
            variant="ghost"
            className="h-5 px-1"
            aria-label={`Pane: ${name}`}
            menuLabel={`Pane: ${name}`}
            items={tab === null ? [{ label: 'Close pane', icon: <XIcon aria-hidden="true" />, onSelect: a.onClose }] : menuOf(a, moreItems)}
          >
            <DotsThreeIcon aria-hidden="true" />
          </MenuButton>
        </span>
      </div>
    );
  }
  // c: the controls show on hover, on focus within, or while selected.
  return (
    <div
      role="group"
      aria-label={groupName}
      className={cn('group absolute flex items-center gap-1.5 px-1.5 text-[11px]', selected ? 'text-foreground' : 'text-muted-foreground')}
      style={style}
      onPointerDown={select}
      data-testid="pane-head"
      data-selected={selected ? 'true' : undefined}
    >
      {tab !== null && <HeaderTestIds tab={tab} />}
      {title}
      {tab !== null && <Chip tab={tab} compact />}
      <span
        className={cn(
          'ml-auto flex shrink-0 items-center gap-0.5 transition-opacity',
          selected || narrow ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100',
        )}
      >
        {[
          { l: 'Split right', I: SquareSplitHorizontalIcon, run: () => a.onSplit('right'), off: !a.canSplit, hide: narrow },
          { l: 'Split down', I: SquareSplitVerticalIcon, run: () => a.onSplit('bottom'), off: !a.canSplit, hide: narrow },
          { l: a.zoomed ? 'Unzoom' : 'Zoom', I: a.zoomed ? ArrowsInSimpleIcon : ArrowsOutSimpleIcon, run: a.onZoom, off: false, hide: tab === null || narrow },
          { l: 'Close pane', I: XIcon, run: a.onClose, off: false, hide: false },
        ]
          .filter((b) => !b.hide)
          .map((b) => (
            <button
              key={b.l}
              type="button"
              className="grid size-5 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
              aria-label={b.l}
              title={b.l}
              disabled={b.off}
              onClick={b.run}
            >
              <b.I className="size-3.5" aria-hidden="true" />
            </button>
          ))}
        {tab !== null && (
          <MenuButton size="xs" variant="ghost" className="h-5 px-1" aria-label={`More: ${name}`} menuLabel={`More: ${name}`} items={narrow ? menuOf(a, moreItems) : moreItems}>
            <DotsThreeIcon aria-hidden="true" />
          </MenuButton>
        )}
      </span>
    </div>
  );
}

// ---- the empty pane ----------------------------------------------------------

function useOpenHere(t: Tiling) {
  const { workspace } = useLem();
  return (machine: MachineSummary, item: InventoryItem) => {
    const had = workspace.snapshot.tabs.find((x) => x.ref.id === item.ref.id && x.guest === undefined);
    if (had !== undefined) {
      const w = t.st.l.workspaces.find((x) => panesOf(x.root).includes(had.id));
      if (w !== undefined) {
        t.switchTo(w.id);
        t.select(had.id);
      }
      return;
    }
    void openInWorkspace(workspace, machine, item);
  };
}

function EmptyPane({ variant, t, style }: { variant: Variant; t: Tiling; style: CSSProperties }) {
  const dialogs = useDialogs();
  const openIds = useOpenIds();
  const open = useOpenHere(t);
  const [query, setQuery] = useState('');
  const listing = useResourceGroups(variant === 'b' ? query : '');
  const body = 'absolute flex overflow-hidden rounded-b-lg border bg-surface';
  if (variant === 'a') {
    return (
      <div className={cn(body, 'rounded-b-xl border-t-0 border-border items-start justify-center overflow-y-auto p-6')} style={style} data-testid="empty-pane">
        <div className="flex w-full max-w-sm flex-col gap-4">
          <p className="text-base font-semibold">Open a terminal or app here</p>
          <div className="flex flex-col gap-3 rounded-lg border border-border p-2">
            {listing.groups.length === 0 ? (
              <p className="px-2 text-sm text-muted-foreground">{listing.loading ? 'Loading…' : emptyText(listing)}</p>
            ) : (
              <ResourceGroups groups={listing.groups} openIds={openIds} onOpen={open} />
            )}
          </div>
          <div className="flex gap-2">
            <Button size="sm" onClick={() => dialogs.open({ kind: 'terminal' })}>
              <PlusIcon aria-hidden="true" />
              New terminal
            </Button>
            <Button size="sm" variant="outline" onClick={() => dialogs.open({ kind: 'app' })}>
              <AppWindowIcon aria-hidden="true" />
              Connect app
            </Button>
          </div>
        </div>
      </div>
    );
  }
  if (variant === 'b') {
    const flat = listing.groups.flatMap((g) => g.items.map((item) => ({ machine: g.machine, item })));
    return (
      <div className={cn(body, 'border-dashed border-input flex-col items-center overflow-y-auto p-6')} style={style} data-testid="empty-pane">
        <div className="flex w-full max-w-md flex-col gap-2">
          <label className="flex h-9 items-center gap-2 rounded-lg border border-input bg-surface px-3 text-sm focus-within:ring-2 focus-within:ring-ring">
            <MagnifyingGlassIcon className="size-4 text-muted-foreground" aria-hidden="true" />
            <span className="sr-only">Open a terminal or app here</span>
            <input
              className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
              placeholder="Open a terminal or app here"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          <ul className="flex flex-col" aria-label="Terminals and apps">
            {flat.map(({ machine, item }) => {
              const I = item.ref.kind === 'terminal' ? TerminalWindowIcon : AppWindowIcon;
              const isOpen = openIds.has(item.ref.id);
              return (
                <li key={item.ref.id}>
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted"
                    onClick={() => open(machine, item)}
                  >
                    <I className="size-4 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{item.label}</span>
                    {isOpen && <span className="font-mono text-[10px] uppercase tracking-wide text-muted-foreground">open</span>}
                    <span className="text-xs text-muted-foreground">{machine.alias}</span>
                  </button>
                </li>
              );
            })}
            <li>
              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted"
                onClick={() => dialogs.open({ kind: 'terminal' })}
              >
                <PlusIcon className="size-4 text-muted-foreground" aria-hidden="true" />
                New terminal
              </button>
            </li>
          </ul>
        </div>
      </div>
    );
  }
  return (
    <div className={cn(body, 'border-dashed border-input items-center justify-center gap-2 p-4')} style={style} data-testid="empty-pane">
      <Button size="sm" onClick={() => dialogs.open({ kind: 'terminal' })}>
        <PlusIcon aria-hidden="true" />
        New terminal
      </Button>
      <Button size="sm" variant="outline" onClick={() => dialogs.open({ kind: 'add' })}>
        Open…
      </Button>
    </div>
  );
}

// ---- the workspace strip -------------------------------------------------------

function Thumb({ root, current }: { root: TreeNode; current: boolean }) {
  const out: Placed[] = [];
  place(root, { x: 0, y: 0, w: 28, h: 18 }, 2, [], out, []);
  return (
    <span aria-hidden="true" className="relative inline-block h-[18px] w-7 shrink-0">
      {out.map((p, i) => (
        <span
          key={i}
          className={cn('absolute rounded-[2px]', p.key === '' ? 'border border-dashed border-input' : current ? 'bg-brand/60' : 'bg-input')}
          style={px(p.rect)}
        />
      ))}
    </span>
  );
}

function useStripDialogs(t: Tiling) {
  const [renaming, setRenaming] = useState<Item | null>(null);
  const [closing, setClosing] = useState<Item | null>(null);
  const [name, setName] = useState('');
  const itemsFor = (w: Item): MenuItem[] => [
    {
      label: 'Rename…',
      icon: <PencilSimpleIcon aria-hidden="true" />,
      onSelect: () => {
        setName(w.name ?? '');
        setRenaming(w);
      },
    },
    {
      label: t.st.l.workspaces.length === 1 ? 'Close all panes' : 'Close workspace…',
      icon: <XIcon aria-hidden="true" />,
      onSelect: () => (t.st.l.workspaces.length === 1 ? t.closeWs(w.id) : setClosing(w)),
    },
  ];
  const auto = renaming === null ? '' : t.label({ id: renaming.id, root: renaming.root });
  const n = closing === null ? 0 : panesOf(closing.root).length;
  const dialogs = (
    <>
      <Dialog open={renaming !== null} onOpenChange={(o) => !o && setRenaming(null)} size="sm" data-testid="rename-workspace">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (renaming !== null) t.rename(renaming.id, name);
            setRenaming(null);
          }}
        >
          <DialogHeader>
            <DialogTitle>Rename workspace</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="ws-name">Name</Label>
              <Input id="ws-name" value={name} placeholder={auto} maxLength={32} onChange={(e) => setName(e.target.value)} autoFocus />
            </div>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setRenaming(null)}>
              Cancel
            </Button>
            <Button type="submit">Save</Button>
          </DialogFooter>
        </form>
      </Dialog>
      <Dialog open={closing !== null} onOpenChange={(o) => !o && setClosing(null)} size="sm" data-testid="close-workspace">
        <DialogHeader>
          <DialogTitle>Close {closing === null ? '' : t.label(closing)}?</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <p className="text-sm text-muted-foreground">
            {n === 1 ? 'Its pane closes.' : `Its ${n} panes close.`} Closing a pane does not stop what runs in it.
          </p>
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={() => setClosing(null)}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={() => {
              if (closing !== null) t.closeWs(closing.id);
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

function Strip({ variant, t, narrow }: { variant: Variant; t: Tiling; narrow: boolean }) {
  const { itemsFor, dialogs } = useStripDialogs(t);
  const all = t.st.l.workspaces;
  const full = all.length >= 20;
  const count = (w: Item) => panesOf(w.root).length;
  const accName = (w: Item, i: number) => `${t.label(w)}, workspace ${i + 1} of ${all.length}, ${count(w)} ${count(w) === 1 ? 'pane' : 'panes'}`;

  if (narrow) {
    const items: MenuItem[] = [
      ...all.map((w) => ({
        label: t.label(w),
        icon: w.id === t.ws.id ? <CheckIcon aria-hidden="true" /> : <span className="size-4" />,
        onSelect: () => t.switchTo(w.id),
      })),
      { label: 'New workspace', icon: <PlusIcon aria-hidden="true" />, onSelect: t.create, disabled: full },
      ...itemsFor(t.ws),
    ];
    return (
      <div className={cn('flex items-center gap-1', variant === 'c' && 'order-last')} data-testid="workspace-strip">
        <MenuButton
          size="sm"
          variant="outline"
          className="min-w-0 max-w-[16rem] justify-start"
          aria-label={`Workspace: ${t.label(t.ws)}`}
          menuLabel="Workspaces"
          items={items}
        >
          <span className="truncate">
            <span className="text-muted-foreground">Workspace: </span>
            {t.label(t.ws)}
          </span>
          <CaretDownIcon aria-hidden="true" />
        </MenuButton>
        {dialogs}
      </div>
    );
  }

  if (variant === 'a') {
    return (
      <div className="flex items-center gap-1 overflow-x-auto pb-0.5" role="tablist" aria-label="Workspaces" data-testid="workspace-strip">
        {all.map((w, i) => {
          const cur = w.id === t.ws.id;
          return (
            <div
              key={w.id}
              className={cn(
                'flex h-9 shrink-0 items-center rounded-lg border text-sm',
                cur ? 'border-input bg-surface shadow-[0_1px_2px_rgba(12,12,12,0.06)]' : 'border-transparent text-secondary-foreground hover:bg-muted',
              )}
            >
              <button
                type="button"
                role="tab"
                aria-selected={cur}
                aria-label={accName(w, i)}
                className="flex h-full max-w-64 items-center gap-2 pl-3 pr-2"
                onClick={() => t.switchTo(w.id)}
              >
                <span className={cn('truncate', cur && 'font-medium text-foreground')}>{t.label(w)}</span>
              </button>
              {cur && (
                <MenuButton size="xs" variant="ghost" className="mr-1 h-6 px-1" aria-label={`Workspace menu: ${t.label(w)}`} menuLabel={t.label(w)} items={itemsFor(w)}>
                  <CaretDownIcon aria-hidden="true" />
                </MenuButton>
              )}
            </div>
          );
        })}
        <Button size="icon-sm" variant="ghost" aria-label="New workspace" title="New workspace" disabled={full} onClick={t.create}>
          <PlusIcon aria-hidden="true" />
        </Button>
        {dialogs}
      </div>
    );
  }

  if (variant === 'b') {
    return (
      <nav aria-label="Workspaces" className="flex w-52 shrink-0 flex-col gap-1 overflow-y-auto rounded-xl border border-border bg-surface p-2" data-testid="workspace-strip">
        <h2 className="px-2 pt-1 pb-1 font-mono text-[11px] uppercase tracking-wide text-muted-foreground">Workspaces</h2>
        {all.map((w, i) => {
          const cur = w.id === t.ws.id;
          return (
            <div key={w.id} className={cn('group flex items-center rounded-md', cur ? 'bg-muted' : 'hover:bg-muted/60')}>
              <button
                type="button"
                aria-current={cur ? 'true' : undefined}
                aria-label={accName(w, i)}
                className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-sm"
                onClick={() => t.switchTo(w.id)}
              >
                <Thumb root={w.root} current={cur} />
                <span className={cn('min-w-0 flex-1 truncate', cur && 'font-medium')}>{t.label(w)}</span>
              </button>
              <MenuButton
                size="xs"
                variant="ghost"
                className={cn('mr-0.5 h-6 px-1', !cur && 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100')}
                aria-label={`Workspace menu: ${t.label(w)}`}
                menuLabel={t.label(w)}
                items={itemsFor(w)}
              >
                <DotsThreeIcon aria-hidden="true" />
              </MenuButton>
            </div>
          );
        })}
        <Button size="sm" variant="ghost" className="justify-start" disabled={full} onClick={t.create}>
          <PlusIcon aria-hidden="true" />
          New workspace
        </Button>
        {dialogs}
      </nav>
    );
  }

  // c: a status line at the bottom.
  return (
    <div className="flex h-8 shrink-0 items-center gap-0.5 rounded-lg border border-border bg-surface px-1 font-mono text-xs" role="tablist" aria-label="Workspaces" data-testid="workspace-strip">
      {all.map((w, i) => {
        const cur = w.id === t.ws.id;
        return (
          <span key={w.id} className="flex items-center">
            <button
              type="button"
              role="tab"
              aria-selected={cur}
              aria-label={accName(w, i)}
              className={cn(
                'flex h-6 items-center gap-1.5 rounded px-2',
                cur ? 'bg-foreground text-background' : 'text-secondary-foreground hover:bg-muted',
              )}
              onClick={() => t.switchTo(w.id)}
            >
              <span className={cur ? 'opacity-60' : 'text-muted-foreground'}>{i + 1}</span>
              <span className="max-w-48 truncate">{t.label(w)}</span>
            </button>
            {cur && (
              <MenuButton size="xs" variant="ghost" className="h-6 px-1" aria-label={`Workspace menu: ${t.label(w)}`} menuLabel={t.label(w)} items={itemsFor(w)}>
                <CaretDownIcon aria-hidden="true" />
              </MenuButton>
            )}
          </span>
        );
      })}
      <button
        type="button"
        className="grid size-6 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
        aria-label="New workspace"
        title="New workspace"
        disabled={full}
        onClick={t.create}
      >
        <PlusIcon className="size-3.5" aria-hidden="true" />
      </button>
      <SelectedLine t={t} />
      {dialogs}
    </div>
  );
}

function SelectedLine({ t }: { t: Tiling }) {
  const tab = t.selectedLeaf === null || t.selectedLeaf === '' ? undefined : t.tabOf(t.selectedLeaf);
  if (tab === undefined) return null;
  return <PathText tab={tab} />;
}

function PathText({ tab }: { tab: Tab }) {
  const s = useConn(tab);
  return (
    <span className="ml-auto truncate pr-2 text-muted-foreground">
      {tab.label} on {tab.machineAlias} · {statusLabel(s)}
    </span>
  );
}

// ---- the phone's pane switcher ------------------------------------------------

function PaneSwitch({ variant, t }: { variant: Variant; t: Tiling }) {
  const keys = leaves(t.ws.root).map((x) => x.pane ?? '');
  if (keys.length < 2) return null;
  const at = Math.max(0, keys.indexOf(t.selectedLeaf ?? ''));
  const nameOf = (k: string) => (k === '' ? 'Empty pane' : (t.tabOf(k)?.label ?? '…'));
  if (variant === 'c') {
    const go = (d: number) => t.select(keys[(at + d + keys.length) % keys.length] ?? null);
    return (
      <div className="flex items-center justify-center gap-2 text-sm" aria-label="Panes" role="group">
        <Button size="icon-sm" variant="ghost" aria-label="Previous pane" onClick={() => go(-1)}>
          <CaretLeftIcon aria-hidden="true" />
        </Button>
        <span className="flex items-center gap-1.5" aria-live="polite">
          {keys.map((k, i) => (
            <span key={k || 'empty'} className={cn('size-1.5 rounded-full', i === at ? 'bg-foreground' : 'bg-input')} aria-hidden="true" />
          ))}
          <span className="sr-only">
            Pane {at + 1} of {keys.length}: {nameOf(keys[at] ?? '')}
          </span>
        </span>
        <Button size="icon-sm" variant="ghost" aria-label="Next pane" onClick={() => go(1)}>
          <CaretRightIcon aria-hidden="true" />
        </Button>
      </div>
    );
  }
  return (
    <div
      role="tablist"
      aria-label="Panes"
      className={cn(
        'flex gap-1 overflow-x-auto',
        variant === 'b' && 'order-last justify-around rounded-xl border border-border bg-surface p-1',
      )}
      data-testid="pane-switch"
    >
      {keys.map((k) => {
        const tab = k === '' ? undefined : t.tabOf(k);
        const I = tab === undefined ? PlusIcon : kindIcon(tab);
        const cur = k === t.selectedLeaf;
        return (
          <button
            key={k || 'empty'}
            type="button"
            role="tab"
            aria-selected={cur}
            className={cn(
              variant === 'b'
                ? 'flex min-w-0 flex-1 flex-col items-center gap-0.5 rounded-lg px-1 py-1 text-[11px]'
                : 'flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-xs',
              cur
                ? variant === 'b'
                  ? 'bg-muted font-medium text-foreground'
                  : 'border-input bg-surface font-medium shadow-[0_1px_2px_rgba(12,12,12,0.06)]'
                : variant === 'b'
                  ? 'text-muted-foreground'
                  : 'border-transparent text-secondary-foreground',
            )}
            onClick={() => t.select(k)}
          >
            <I className="size-4 shrink-0" aria-hidden="true" />
            <span className="max-w-full truncate">{nameOf(k)}</span>
          </button>
        );
      })}
    </div>
  );
}

// ---- the whole layer ------------------------------------------------------

const HEAD: Record<Variant, number> = { a: 32, b: 22, c: 22 };

export function TilingView({
  variant,
  t,
  slots,
  narrow,
  keys,
  granted,
  onGive,
}: {
  variant: Variant;
  t: Tiling;
  slots: readonly Tab[];
  narrow: boolean;
  keys: string | null;
  granted: string | null;
  onGive: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const size = useSize(box);
  const gap = narrow ? 0 : 8;
  const head = HEAD[variant] + (narrow ? 6 : 0);
  const zoomed = t.st.zoom[t.ws.id];
  const out: Placed[] = [];
  const seps: Sep[] = [];
  const all = { x: 0, y: 0, w: size.w, h: size.h };
  if (narrow) {
    if (t.selectedLeaf !== null) out.push({ key: t.selectedLeaf, rect: all });
  } else if (zoomed !== undefined) out.push({ key: zoomed, rect: all });
  else place(t.ws.root, all, gap, [], out, seps);
  const rectOf = new Map(out.map((p) => [p.key, p.rect]));
  const split = canSplit(t.ws) === null;

  // A divider's drag: the cover over the container, pointer capture on the
  // divider, and every slot pointer-events: none (§5.2, all three). The new
  // weights apply on release; meanwhile an outline.
  const [drag, setDrag] = useState<{ sep: Sep; start: number; delta: number } | null>(null);
  const weightsOf = (d: { sep: Sep; delta: number }) => {
    const w = [...d.sep.weights];
    const a = w[d.sep.index] ?? 0;
    const b = w[d.sep.index + 1] ?? 0;
    let dw = Math.round((d.delta / d.sep.total) * 10000);
    dw = Math.max(1000 - a, Math.min(b - 1000, dw));
    w[d.sep.index] = a + dw;
    w[d.sep.index + 1] = b - dw;
    return { w, dpx: (dw / 10000) * d.sep.total };
  };
  useEffect(() => {
    if (drag === null) return;
    const stop = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return;
      setDrag(null);
    };
    window.addEventListener('keydown', stop);
    window.addEventListener('blur', stop);
    return () => {
      window.removeEventListener('keydown', stop);
      window.removeEventListener('blur', stop);
    };
  }, [drag]);

  const dragging = drag !== null;
  const headStyle = (r: Rect): CSSProperties => px({ x: r.x, y: r.y, w: r.w, h: head });
  const bodyRect = (r: Rect): Rect => ({ x: r.x, y: r.y + head, w: r.w, h: Math.max(0, r.h - head) });
  const actions = (key: string): PaneActions => ({
    canSplit: split,
    zoomed: zoomed === key,
    onSplit: (side) => t.split(key, side),
    onZoom: () => t.zoom(zoomed === key ? null : key),
    onClose: () => t.close(key),
  });

  return (
    <div className={cn('flex min-h-0 min-w-0 flex-1 flex-col', narrow ? 'gap-2' : 'gap-2')}>
      {narrow && variant !== 'b' && <PaneSwitch variant={variant} t={t} />}
      <div ref={box} className="relative min-h-0 flex-1" data-testid="panes" data-dragging={dragging ? 'true' : undefined}>
        {/* Headers first, in tree order. */}
        {out.map((p) => {
          const tab = p.key === '' ? null : (t.tabOf(p.key) ?? null);
          return (
            <Header
              key={`head-${p.key || 'empty'}`}
              variant={variant}
              tab={tab}
              width={p.rect.w}
              selected={!narrow && p.key === t.selectedLeaf && out.length > 1}
              keyed={tab !== null && tab.id === keys}
              a={actions(p.key)}
              onSelect={() => t.select(p.key)}
              style={headStyle(p.rect)}
              narrow={narrow}
            />
          );
        })}
        {/* Every frame's slot, in creation order: never moved. */}
        {slots.map((tab) => {
          const r = rectOf.get(tab.id);
          return (
            <FrameSlot
              key={tab.id}
              tab={tab}
              place={cn(r === undefined ? 'hidden' : 'absolute', variant !== 'a' && 'rounded-t-lg border-t', variant !== 'a' && '!rounded-lg', dragging && 'pointer-events-none')}
              style={r === undefined ? undefined : px(bodyRect(r))}
              bare={false}
              keys={tab.id === keys}
              covered={tab.id !== granted}
              onGive={() => {
                onGive();
                t.select(tab.id);
              }}
            />
          );
        })}
        {out.map((p) => {
          if (p.key === '') return <EmptyPane key="empty" variant={variant} t={t} style={px(bodyRect(p.rect))} />;
          const tab = t.tabOf(p.key);
          if (tab === undefined) return null;
          return (
            <div
              key={`state-${p.key}`}
              className="pointer-events-none absolute [&>*:not(.pointer-events-none)]:pointer-events-auto"
              style={px(bodyRect(p.rect))}
            >
              <PaneState tab={tab} place="absolute inset-0 rounded-b-lg" />
            </div>
          );
        })}
        {/* Dividers: the gaps, never over a frame. */}
        {seps.map((s) => {
          const row = s.dir === 'row';
          const live = drag !== null && drag.sep.path.join('.') === s.path.join('.') && drag.sep.index === s.index;
          const value = Math.round((s.weights[s.index] ?? 0) / 100);
          return (
            <div
              key={`sep-${s.path.join('.')}-${s.index}`}
              role="separator"
              aria-orientation={row ? 'vertical' : 'horizontal'}
              aria-valuenow={value}
              aria-valuemin={10}
              aria-valuemax={90}
              aria-label="Resize panes"
              tabIndex={0}
              className={cn(
                'group absolute z-20 touch-none outline-none',
                row ? 'cursor-col-resize' : 'cursor-row-resize',
              )}
              style={px(s.rect)}
              data-testid="divider"
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                e.currentTarget.setPointerCapture(e.pointerId);
                setDrag({ sep: s, start: row ? e.clientX : e.clientY, delta: 0 });
              }}
              onPointerMove={(e) => {
                if (drag === null || !live) return;
                setDrag({ ...drag, delta: (row ? e.clientX : e.clientY) - drag.start });
              }}
              onPointerUp={() => {
                if (drag === null || !live) return;
                const { w } = weightsOf(drag);
                setDrag(null);
                if (drag.delta !== 0) t.resize(s.path, w);
              }}
              onPointerCancel={() => setDrag(null)}
              onKeyDown={(e) => {
                const back = row ? 'ArrowLeft' : 'ArrowUp';
                const fwd = row ? 'ArrowRight' : 'ArrowDown';
                if (e.key !== back && e.key !== fwd) return;
                e.preventDefault();
                const step = e.key === fwd ? 500 : -500;
                const { w } = weightsOf({ sep: s, delta: (step / 10000) * s.total });
                t.resize(s.path, w);
              }}
            >
              <span
                aria-hidden="true"
                className={cn(
                  'absolute rounded-full bg-transparent transition-colors group-hover:bg-input group-focus-visible:bg-brand',
                  row ? 'inset-y-2 left-1/2 w-0.5 -translate-x-1/2' : 'inset-x-2 top-1/2 h-0.5 -translate-y-1/2',
                  live && '!bg-input',
                )}
              />
            </div>
          );
        })}
        {drag !== null && (
          <>
            {/* The cover: the pointer is the dashboard's until release. */}
            <div className={cn('absolute inset-0 z-30', drag.sep.dir === 'row' ? 'cursor-col-resize' : 'cursor-row-resize')} data-testid="drag-cover" />
            <DragOutline drag={drag} dpx={weightsOf(drag).dpx} />
          </>
        )}
      </div>
      {narrow && variant === 'b' && <PaneSwitch variant={variant} t={t} />}
    </div>
  );
}

function DragOutline({ drag, dpx }: { drag: { sep: Sep }; dpx: number }) {
  const r = drag.sep.rect;
  const row = drag.sep.dir === 'row';
  const moved = row ? { ...r, x: r.x + dpx } : { ...r, y: r.y + dpx };
  return (
    <div className="pointer-events-none absolute z-40 flex items-center justify-center" style={px(moved)} data-testid="drag-outline">
      <span className={cn('rounded-full bg-brand', row ? 'h-full w-1' : 'h-1 w-full')} />
    </div>
  );
}

/** The parts around the panes, by variant: where the strip goes. */
export function TilingFrame({
  variant,
  t,
  narrow,
  children,
}: {
  variant: Variant;
  t: Tiling;
  narrow: boolean;
  children: ReactNode;
}) {
  const strip = <Strip variant={variant} t={t} narrow={narrow} />;
  if (narrow) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-2">
        {variant !== 'c' && strip}
        {children}
        {variant === 'c' && strip}
      </div>
    );
  }
  if (variant === 'b') {
    return (
      <div className="flex min-h-0 flex-1 gap-3">
        {strip}
        {children}
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {variant === 'a' && strip}
      {children}
      {variant === 'c' && strip}
    </div>
  );
}

export const useStableSlots = (tabs: readonly Tab[]) => useMemo(() => [...tabs].sort((a, b) => a.seq - b.seq), [tabs]);
