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
  EyeIcon,
  GearSixIcon,
  HardDrivesIcon,
  HouseIcon,
  LayoutIcon,
  MagnifyingGlassIcon,
  SidebarSimpleIcon,
  SignOutIcon,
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
  useSyncExternalStore,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { useLem } from '@/app-context';
import { Dot, Eyebrow, LemLogo } from '@/components/brand';
import { NavLink } from '@/components/shell/nav';
import { Kbd, modShortcut } from '@/components/ui/kbd';
import { navigate } from '@/lib/router';
import { normalise, pruneLeaves } from '@/runtime/layout/normalise';
import { useDialogs } from '@/components/dialogs/controller';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/card';
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { MenuButton, type MenuItem } from '@/components/ui/menu';
import type { InventoryItem, MachineSummary } from '@/api/types';
import { openInWorkspace } from '@/lib/open-resource';
import { cn } from '@/lib/utils';
import { freshId, leaf, leaves, panesOf, split as splitNode, type Dir, type Item, type Layout, type PaneDoc, type TreeNode } from '@/runtime/layout/model';
import {
  canSplit,
  closeEmpty,
  closePane,
  closeWorkspace,
  createWorkspace,
  movePane,
  moveWorkspace,
  openPane,
  renameWorkspace,
  resizeSplit,
  splitPane,
  swapPanes,
  type Side,
} from '@/runtime/layout/ops';
import type { Tab } from '@/runtime/workspace';
import { chipTone, connecting, statusLabel, tone, useConn } from './conn';
import { FrameSlot, PaneState } from './Panes';
import { ResourceGroups, emptyText, useOpenIds, useResourceGroups } from './ResourceList';

export type Variant = 'a' | 'b' | 'c' | 'r';

export function spikeVariant(): Variant {
  if (ui.chrome !== null) return 'r';
  const v = typeof localStorage === 'undefined' ? null : localStorage.getItem('lem-spike-variant');
  return v === 'b' || v === 'c' ? v : 'a';
}

// ---- round 2: the chrome and the pane style, page-wide -------------------

export type Chrome = 'toolbar' | 'sidebar';
interface Ui {
  /** null: round 1 (the app's own sidebar and top bar). */
  chrome: Chrome | null;
  compact: boolean;
  focus: boolean;
  /** The navigation (rail or sidebar) shown. */
  nav: boolean;
  /** The resources panel shown (a source of drags). */
  res: boolean;
  /** A workspace entry under a dragged pane. */
  dropWs: string | null;
}
const readLs = (k: string): string | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage.getItem(k);
  } catch {
    return null;
  }
};
const chromeLs = readLs('lem-spike-chrome');
let ui: Ui = {
  chrome: chromeLs === 'toolbar' || chromeLs === 'sidebar' ? chromeLs : null,
  compact: readLs('lem-spike-style') === 'compact',
  focus: false,
  nav: true,
  res: false,
  dropWs: null,
};
const uiSubs = new Set<() => void>();
export function setUi(p: Partial<Ui>): void {
  ui = { ...ui, ...p };
  for (const f of uiSubs) f();
}
export function useUi(): Ui {
  return useSyncExternalStore(
    (f) => {
      uiSubs.add(f);
      return () => uiSubs.delete(f);
    },
    () => ui,
  );
}

/** Where a drop puts a pane: beside a pane, or along the workspace's edge. */
export type Place = { beside: string; side: Side } | { edge: Side };

/** A pane along the workspace's whole edge: the full height (left, right) or
 * width (top, bottom) beside everything else. Not in ops.ts (the ADR has no
 * such drop): the tree's root wrapped, then normalise. */
function edgeDrop(l: Layout, wsId: string, pane: string, side: Side): Layout | null {
  const lifted = l.workspaces.map((w) => ({ ...w, root: pruneLeaves(w.root, (x) => x.pane !== pane) }));
  const i = lifted.findIndex((w) => w.id === wsId);
  const w = lifted[i];
  if (w === undefined) return null;
  if (leaves(w.root).length >= 8) return null;
  const dir: Dir = side === 'left' || side === 'right' ? 'row' : 'column';
  const first = side === 'left' || side === 'top';
  const mine = leaf(pane, 3000);
  const rest = { ...w.root, weight: 7000 };
  const root = splitNode(dir, first ? [mine, rest] : [rest, mine]);
  const next: Layout = { ...l, workspaces: lifted.map((x, j) => (j === i ? { ...x, root } : x)) };
  return normalise(next, l).layout;
}

/** The path of the split holding `key`'s leaf, and its child count. */
function parentOf(n: TreeNode, key: string, path: number[] = []): { path: number[]; n: number } | null {
  if (n.kind === 'leaf') return null;
  for (const [i, c] of n.children.entries()) {
    if (c.kind === 'leaf' && (c.pane ?? '') === key) return { path, n: n.children.length };
    const r = parentOf(c, key, [...path, i]);
    if (r !== null) return r;
  }
  return null;
}

/** 10000 in `n` even parts, integers. */
const evenWeights = (n: number) => Array.from({ length: n }, (_, i) => Math.floor(10000 / n) + (i < 10000 % n ? 1 : 0));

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
  move: (pane: string, to: Place | { workspace: string }) => void;
  swap: (a: string, b: string) => void;
  moveWs: (id: string, to: number) => void;
  even: (key: string) => void;
  /** The next tab of this resource goes there, not by §4.7. */
  placeNext: (refId: string, to: Place) => void;
}

export function useTiling(tabs: readonly Tab[], narrow: boolean): Tiling {
  const { workspace } = useLem();
  const pending = useRef<{ refId: string; to: Place } | null>(null);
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
        const want = pending.current;
        if (want !== null && want.refId === t.ref.id) {
          pending.current = null;
          const target = 'edge' in want.to ? current : null;
          const before = l;
          if ('beside' in want.to) {
            const m = movePane(l, r.pane, want.to);
            if (m.ok) l = m.layout;
            current = l.workspaces.find((w) => panesOf(w.root).includes(r.pane))?.id ?? current;
          } else if (target !== null) {
            // The workspace the drop was made in: where the user was.
            const at = s.current;
            l = edgeDrop(l, at, r.pane, want.to.edge) ?? before;
            current = at;
          }
        }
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
    move: (pane, to) =>
      edit((s) => {
        const z = { ...s.zoom };
        delete z[s.current];
        if ('edge' in to) {
          const l = edgeDrop(s.l, s.current, pane, to.edge);
          return l === null ? s : { ...s, l, selected: pane, zoom: z };
        }
        const r = movePane(s.l, pane, to);
        if (!r.ok) return s;
        const still = r.layout.workspaces.some((w) => w.id === s.current);
        return { ...s, l: r.layout, selected: pane, zoom: z, current: still ? s.current : (r.layout.workspaces[0]?.id ?? s.current) };
      }),
    swap: (a, b) =>
      edit((s) => {
        const r = swapPanes(s.l, a, b);
        return r.ok ? { ...s, l: r.layout, selected: a } : s;
      }),
    moveWs: (id, to) =>
      edit((s) => {
        const r = moveWorkspace(s.l, id, to);
        return r.ok ? { ...s, l: r.layout } : s;
      }),
    even: (key) =>
      edit((s) => {
        const w = s.l.workspaces.find((x) => x.id === s.current);
        const p = w === undefined ? null : parentOf(w.root, key);
        if (p === null) return s;
        const r = resizeSplit(s.l, s.current, p.path, evenWeights(p.n));
        return r.ok ? { ...s, l: r.layout } : s;
      }),
    placeNext: (refId, to) => {
      pending.current = { refId, to };
    },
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
  /** Round 2: Even sizes for the split holding this pane. */
  onEven?: () => void;
  /** Round 2: Close shows (not the only empty pane). */
  closable?: boolean;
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
  compact = false,
  onGrab,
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
  compact?: boolean;
  /** Round 2: a press on the header (not its buttons) may start a move. */
  onGrab?: (e: ReactPointerEvent<HTMLDivElement>) => void;
}) {
  const Icon = tab === null ? PlusIcon : kindIcon(tab);
  const name = tab === null ? 'Empty pane' : tab.label;
  // The chip's words from 540 px, the buttons' words from 760 px: the
  // names never give way to them.
  const wide = width >= 540;
  const roomy = width >= 760;
  // Round 2: a narrow pane's buttons move into More.
  const tight = variant === 'r' && (narrow || width < 300);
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
  const select = (e: ReactPointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button') !== null) return;
    onSelect();
    onGrab?.(e);
  };
  // Round 2: Close and Even sizes live in More.
  const closeItem: MenuItem = { label: 'Close pane', icon: <XIcon aria-hidden="true" />, onSelect: a.onClose };
  const evenItem: MenuItem[] = a.onEven === undefined ? [] : [{ label: 'Even sizes', onSelect: a.onEven }];
  const rMenu: MenuItem[] =
    tab === null
      ? a.closable === false
        ? []
        : [closeItem]
      : tight
        ? [...evenItem, ...menuOf(a, moreItems).slice(0, -1), closeItem]
        : [...evenItem, ...moreItems, closeItem];
  if (variant === 'r' && compact) {
    const tiny = (l: string, I: typeof XIcon, run: () => void, off = false) => (
      <button
        key={l}
        type="button"
        className="grid size-5 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
        aria-label={l}
        title={l}
        disabled={off}
        onClick={run}
      >
        <I className="size-3.5" aria-hidden="true" />
      </button>
    );
    return (
      <div
        role="group"
        aria-label={groupName}
        className={cn(
          'absolute flex cursor-grab items-center gap-1.5 overflow-hidden px-1.5 text-[11px] active:cursor-grabbing',
          keyed ? 'bg-brand/15 text-foreground' : selected ? 'bg-muted text-foreground' : 'bg-subtle text-secondary-foreground',
        )}
        style={style}
        onPointerDown={select}
        data-testid="pane-head"
        data-selected={selected ? 'true' : undefined}
        data-keys={keyed ? 'true' : undefined}
      >
        {tab !== null && <HeaderTestIds tab={tab} />}
        {keyed && <span aria-hidden="true" className="h-3 w-0.5 shrink-0 rounded-full bg-brand" />}
        {title}
        {tab !== null && <Chip tab={tab} compact />}
        <span className="ml-auto flex shrink-0 items-center">
          {!tight && tiny('Split right', SquareSplitHorizontalIcon, () => a.onSplit('right'), !a.canSplit)}
          {!tight && tiny('Split down', SquareSplitVerticalIcon, () => a.onSplit('bottom'), !a.canSplit)}
          {!tight && tab !== null && tiny(a.zoomed ? 'Unzoom' : 'Zoom', a.zoomed ? ArrowsInSimpleIcon : ArrowsOutSimpleIcon, a.onZoom)}
          {rMenu.length > 0 && (
            <MenuButton size="xs" variant="ghost" className="h-5 px-1" aria-label={`More: ${name}`} menuLabel={`More: ${name}`} items={rMenu}>
              <DotsThreeIcon aria-hidden="true" />
            </MenuButton>
          )}
        </span>
      </div>
    );
  }
  if (variant === 'a' || variant === 'r') {
    return (
      <div
        role="group"
        aria-label={groupName}
        className={cn(
          'absolute flex items-center gap-2 rounded-t-xl border border-b-0 bg-surface px-2 text-xs',
          variant === 'r' && 'cursor-grab overflow-hidden active:cursor-grabbing',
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
          {!narrow && !tight && (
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
          {variant === 'r'
            ? rMenu.length > 0 && (
                <MenuButton size="xs" variant="ghost" aria-label={`More: ${name}`} menuLabel={`More: ${name}`} items={rMenu}>
                  <DotsThreeIcon aria-hidden="true" />
                </MenuButton>
              )
            : tab !== null && (
                <MenuButton size="xs" variant="ghost" aria-label={`More: ${name}`} menuLabel={`More: ${name}`} items={narrow ? menuOf(a, moreItems) : moreItems}>
                  <DotsThreeIcon aria-hidden="true" />
                </MenuButton>
              )}
          {variant === 'a' && (
            <Button size="xs" variant="ghost" aria-label="Close pane" title="Close pane" onClick={a.onClose}>
              <XIcon aria-hidden="true" />
            </Button>
          )}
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

function EmptyPane({ variant, t, style, compact = false }: { variant: Variant; t: Tiling; style: CSSProperties; compact?: boolean }) {
  const dialogs = useDialogs();
  const openIds = useOpenIds();
  const open = useOpenHere(t);
  const [query, setQuery] = useState('');
  const listing = useResourceGroups(variant === 'b' || variant === 'r' ? query : '');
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
  if (variant === 'b' || variant === 'r') {
    const flat = listing.groups.flatMap((g) => g.items.map((item) => ({ machine: g.machine, item })));
    return (
      <div
        className={cn(body, 'border-dashed border-input flex-col items-center overflow-y-auto p-6', compact && 'rounded-none border-0 bg-surface')}
        style={style}
        data-testid="empty-pane"
      >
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

  if (variant === 'r') return <StripR t={t} itemsFor={itemsFor} dialogs={dialogs} full={full} accName={accName} />;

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

type Zone = Side | 'centre';
type Grab = {
  src: { pane: string } | { res: { machine: MachineSummary; item: InventoryItem } };
  name: string;
  x0: number;
  y0: number;
  x: number;
  y: number;
  on: boolean;
  /** Over a pane's zone, or the workspace's outer edge. */
  target: { key: string; zone: Zone } | { edge: Side } | null;
  ws: string | null;
};

/** The resources panel's way to start a drag here (set by TilingView). */
let startGrab: ((g: Pick<Grab, 'src' | 'name' | 'x0' | 'y0'>) => void) | null = null;

/** The outer band (px) of the workspace where a drop spans its whole edge. */
const EDGE = 22;
const ZONE_WORD: Record<Zone, string> = { left: 'Left', right: 'Right', top: 'Above', bottom: 'Below', centre: 'Swap' };

/** A copy of the tree with the split at `path` given `weights` (a live resize). */
function withWeights(n: TreeNode, path: number[], weights: number[]): TreeNode {
  if (n.kind === 'leaf') return n;
  if (path.length === 0) return { ...n, children: n.children.map((c, i) => ({ ...c, weight: weights[i] ?? c.weight })) };
  const [h, ...rest] = path;
  return { ...n, children: n.children.map((c, i) => (i === h ? withWeights(c, rest, weights) : c)) };
}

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
  const u = useUi();
  const r2 = variant === 'r';
  const compact = r2 && (u.compact || u.focus);
  const box = useRef<HTMLDivElement>(null);
  const size = useSize(box);
  const gap = narrow ? 0 : compact ? 4 : 8;
  const head = r2 ? (compact ? 22 : 32) + (narrow && !compact ? 4 : 0) : HEAD[variant] + (narrow ? 6 : 0);
  const zoomed = t.st.zoom[t.ws.id];
  const split = canSplit(t.ws) === null;
  const { workspace } = useLem();
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;

  // A divider's drag: the cover over the container, pointer capture on the
  // divider, and every slot pointer-events: none (§5.2, all three). Round 1:
  // the new weights apply on release, an outline meanwhile. Round 2: the
  // boxes follow the pointer (live), while each frame keeps the size it had
  // (held) until the pointer rests 250 ms or is released: one resize to the
  // engine per rest, not one per step.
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
  const root = r2 && drag !== null ? withWeights(t.ws.root, drag.sep.path, weightsOf(drag).w) : t.ws.root;

  const out: Placed[] = [];
  const seps: Sep[] = [];
  const all = { x: 0, y: 0, w: size.w, h: size.h };
  if (narrow) {
    if (t.selectedLeaf !== null) out.push({ key: t.selectedLeaf, rect: all });
  } else if (zoomed !== undefined) out.push({ key: zoomed, rect: all });
  else place(root, all, gap, [], out, seps);
  const rectOf = new Map(out.map((p) => [p.key, p.rect]));
  const bodyRect = (r: Rect): Rect => ({ x: r.x, y: r.y + head, w: r.w, h: Math.max(0, r.h - head) });
  const outRef = useRef(out);
  outRef.current = out;

  // Held frame sizes during a live resize; caught up after a rest.
  const [held, setHeld] = useState<Map<string, { w: number; h: number }> | null>(null);
  const rest = useRef<number | undefined>(undefined);
  // Only terminals are held: an app's box sends nothing to the engine, so it reflows live.
  const sizesNow = () =>
    new Map(
      outRef.current
        .filter((p) => t.tabOf(p.key)?.ref.kind === 'terminal')
        .map((p) => [p.key, { w: p.rect.w, h: Math.max(0, p.rect.h - head) }]),
    );
  useEffect(() => {
    if (drag === null) return;
    const stop = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return;
      setDrag(null);
      setHeld(null);
    };
    window.addEventListener('keydown', stop);
    window.addEventListener('blur', stop);
    return () => {
      window.removeEventListener('keydown', stop);
      window.removeEventListener('blur', stop);
    };
  }, [drag]);

  // A pane's (or a resource's) move: pointer capture on its header, the cover
  // up from the first move, zones on the pane under the pointer, the
  // workspace's outer edges, and the strip's entries.
  const [grab, setGrab] = useState<Grab | null>(null);
  const grabRef = useRef(grab);
  grabRef.current = grab;
  useEffect(() => {
    startGrab = (g) => setGrab({ ...g, x: g.x0, y: g.y0, on: false, target: null, ws: null });
    return () => {
      startGrab = null;
    };
  }, []);
  const grabbing = grab !== null;
  useEffect(() => {
    if (!grabbing) return;
    const hit = (x: number, y: number, g: Grab): Pick<Grab, 'target' | 'ws'> => {
      const el = document.elementFromPoint(x, y)?.closest('[data-ws-id]');
      const ws = el?.getAttribute('data-ws-id') ?? null;
      if (ws !== null && 'pane' in g.src) return { target: null, ws: ws === t.ws.id ? null : ws };
      const b = box.current?.getBoundingClientRect();
      if (b === undefined) return { target: null, ws: null };
      const px0 = x - b.left;
      const py0 = y - b.top;
      if (px0 < 0 || py0 < 0 || px0 > b.width || py0 > b.height) return { target: null, ws: null };
      const edges: [Side, number][] = [
        ['left', px0],
        ['right', b.width - px0],
        ['top', py0],
        ['bottom', b.height - py0],
      ];
      const nearest = edges.sort((p, q) => p[1] - q[1])[0];
      if (nearest !== undefined && nearest[1] < EDGE && outRef.current.length > 1) return { target: { edge: nearest[0] }, ws: null };
      const mine = 'pane' in g.src ? g.src.pane : null;
      const p = outRef.current.find(
        (o) => o.key !== '' && o.key !== mine && px0 >= o.rect.x && px0 <= o.rect.x + o.rect.w && py0 >= o.rect.y && py0 <= o.rect.y + o.rect.h,
      );
      if (p === undefined) return { target: null, ws: null };
      const fx = (px0 - p.rect.x) / p.rect.w;
      const fy = (py0 - p.rect.y) / p.rect.h;
      const d: [Side, number][] = [
        ['left', fx],
        ['right', 1 - fx],
        ['top', fy],
        ['bottom', 1 - fy],
      ];
      const side = d.sort((p1, q) => p1[1] - q[1])[0];
      const zone: Zone = side !== undefined && side[1] < 0.25 ? side[0] : 'centre';
      // A resource has no pane to swap: its centre is no drop.
      if (zone === 'centre' && 'res' in g.src) return { target: null, ws: null };
      return { target: { key: p.key, zone }, ws: null };
    };
    const move = (e: PointerEvent) => {
      const g = grabRef.current;
      if (g === null) return;
      const on = g.on || Math.hypot(e.clientX - g.x0, e.clientY - g.y0) > 4;
      const h = on ? hit(e.clientX, e.clientY, g) : { target: null, ws: null };
      if (h.ws !== ui.dropWs) setUi({ dropWs: h.ws });
      setGrab({ ...g, x: e.clientX, y: e.clientY, on, ...h });
    };
    const end = (apply: boolean) => {
      const g = grabRef.current;
      setGrab(null);
      setUi({ dropWs: null });
      if (!apply || g === null || !g.on) return;
      if ('res' in g.src) {
        const { machine, item } = g.src.res;
        const to: Place | null =
          g.target === null
            ? null
            : 'edge' in g.target
              ? { edge: g.target.edge }
              : g.target.zone === 'centre'
                ? null
                : { beside: g.target.key, side: g.target.zone };
        if (to === null) return;
        t.placeNext(item.ref.id, to);
        void openInWorkspace(workspaceRef.current, machine, item);
        return;
      }
      const pane = g.src.pane;
      if (g.ws !== null) t.move(pane, { workspace: g.ws });
      else if (g.target === null) return;
      else if ('edge' in g.target) t.move(pane, { edge: g.target.edge });
      else if (g.target.zone === 'centre') t.swap(pane, g.target.key);
      else t.move(pane, { beside: g.target.key, side: g.target.zone });
    };
    const up = () => end(true);
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') end(false);
    };
    const cancel = () => end(false);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', key);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', key);
      window.removeEventListener('blur', cancel);
    };
  }, [grabbing, t]);

  const moving = grab?.on === true;
  const dragging = drag !== null || moving;
  const headStyle = (r: Rect): CSSProperties => px({ x: r.x, y: r.y, w: r.w, h: head });
  const actions = (key: string): PaneActions => ({
    canSplit: split,
    zoomed: zoomed === key,
    onSplit: (side) => t.split(key, side),
    onZoom: () => t.zoom(zoomed === key ? null : key),
    onClose: () => t.close(key),
    ...(r2 && parentOf(t.ws.root, key) !== null ? { onEven: () => t.even(key) } : {}),
    closable: !(key === '' && t.st.l.workspaces.length === 1 && out.length === 1),
  });
  const slotShape = r2 ? (compact ? '!rounded-none !border-0' : '') : variant !== 'a' ? 'rounded-t-lg border-t !rounded-lg' : '';

  return (
    <div className={cn('flex min-h-0 min-w-0 flex-1 flex-col', compact ? 'gap-0' : 'gap-2')}>
      {narrow && variant !== 'b' && !(r2 && u.focus) && <PaneSwitch variant={variant} t={t} />}
      <div
        ref={box}
        className={cn('relative min-h-0 flex-1', compact && !narrow && 'bg-border')}
        data-testid="panes"
        data-dragging={dragging ? 'true' : undefined}
      >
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
              compact={compact}
              {...(r2 && !narrow && tab !== null
                ? {
                    onGrab: (e: ReactPointerEvent<HTMLDivElement>) => {
                      if (e.button !== 0) return;
                      e.currentTarget.setPointerCapture(e.pointerId);
                      setGrab({
                        src: { pane: p.key },
                        name: tab.label,
                        x0: e.clientX,
                        y0: e.clientY,
                        x: e.clientX,
                        y: e.clientY,
                        on: false,
                        target: null,
                        ws: null,
                      });
                    },
                  }
                : {})}
            />
          );
        })}
        {/* Every frame's slot, in creation order: never moved. */}
        {slots.map((tab) => {
          const r = rectOf.get(tab.id);
          const h = held?.get(tab.id);
          return (
            <FrameSlot
              key={tab.id}
              tab={tab}
              place={cn(r === undefined ? 'hidden' : 'absolute', slotShape, dragging && 'pointer-events-none')}
              style={r === undefined ? undefined : px(bodyRect(r))}
              {...(h === undefined ? {} : { innerStyle: { width: h.w, height: h.h, flex: 'none' } })}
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
        {/* Compact: no borders, so the keys ring is drawn over the frame's edge. */}
        {compact &&
          out.map((p) =>
            p.key !== '' && p.key === keys ? (
              <div
                key="ring"
                aria-hidden="true"
                className="pointer-events-none absolute z-10 ring-2 ring-inset ring-brand"
                style={px(bodyRect(p.rect))}
                data-testid="keys-ring"
              />
            ) : null,
          )}
        {out.map((p) => {
          if (p.key === '') return <EmptyPane key="empty" variant={variant} t={t} style={px(bodyRect(p.rect))} compact={compact} />;
          const tab = t.tabOf(p.key);
          if (tab === undefined) return null;
          return (
            <div
              key={`state-${p.key}`}
              className="pointer-events-none absolute [&>*:not(.pointer-events-none)]:pointer-events-auto"
              style={px(bodyRect(p.rect))}
            >
              <PaneState tab={tab} place={cn('absolute inset-0', !compact && 'rounded-b-lg')} />
            </div>
          );
        })}
        {/* Dividers: the gaps, never over a frame. */}
        {seps.map((s) => {
          const row = s.dir === 'row';
          const isLive = drag !== null && drag.sep.path.join('.') === s.path.join('.') && drag.sep.index === s.index;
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
              className={cn('group absolute z-20 touch-none outline-none', row ? 'cursor-col-resize' : 'cursor-row-resize')}
              style={px(s.rect)}
              data-testid="divider"
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                e.currentTarget.setPointerCapture(e.pointerId);
                setDrag({ sep: s, start: row ? e.clientX : e.clientY, delta: 0 });
                if (r2) setHeld(sizesNow());
              }}
              onPointerMove={(e) => {
                if (drag === null || !isLive) return;
                setDrag({ ...drag, delta: (row ? e.clientX : e.clientY) - drag.start });
                if (r2) {
                  window.clearTimeout(rest.current);
                  rest.current = window.setTimeout(() => setHeld(sizesNow()), 250);
                }
              }}
              onPointerUp={() => {
                if (drag === null || !isLive) return;
                window.clearTimeout(rest.current);
                const { w } = weightsOf(drag);
                setDrag(null);
                setHeld(null);
                if (drag.delta !== 0) t.resize(s.path, w);
              }}
              onPointerCancel={() => {
                setDrag(null);
                setHeld(null);
              }}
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
                  isLive && (r2 ? '!bg-brand' : '!bg-input'),
                )}
              />
            </div>
          );
        })}
        {dragging && (
          // The cover: the pointer is the dashboard's until release.
          <div
            className={cn(
              'absolute inset-0 z-30',
              drag !== null ? (drag.sep.dir === 'row' ? 'cursor-col-resize' : 'cursor-row-resize') : 'cursor-grabbing',
            )}
            data-testid="drag-cover"
          />
        )}
        {drag !== null && !r2 && <DragOutline drag={drag} dpx={weightsOf(drag).dpx} />}
        {moving && grab !== null && <MoveOverlay grab={grab} out={out} size={size} />}
      </div>
      {narrow && variant === 'b' && <PaneSwitch variant={variant} t={t} />}
      {moving && grab !== null && (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed z-50 flex items-center gap-1.5 rounded-md border border-border bg-surface px-2 py-1 text-xs font-medium shadow-[0_8px_24px_rgba(12,12,12,0.18)]"
          style={{ left: grab.x + 14, top: grab.y + 14 }}
          data-testid="drag-ghost"
        >
          {'res' in grab.src ? <PlusIcon className="size-3.5" aria-hidden="true" /> : null}
          {grab.name}
        </div>
      )}
    </div>
  );
}

/** While a pane or resource is dragged: the source dimmed, the five zones on
 * the pane under the pointer, the workspace's edges, and where it lands. */
function MoveOverlay({ grab, out, size }: { grab: Grab; out: Placed[]; size: { w: number; h: number } }) {
  const srcKey = 'pane' in grab.src ? grab.src.pane : null;
  const src = out.find((o) => o.key === srcKey);
  const tg = grab.target;
  const target = tg !== null && 'key' in tg ? out.find((o) => o.key === tg.key) : undefined;
  let land: Rect | null = null;
  let word = '';
  if (tg !== null && 'edge' in tg) {
    const f = 0.3;
    land =
      tg.edge === 'left'
        ? { x: 0, y: 0, w: size.w * f, h: size.h }
        : tg.edge === 'right'
          ? { x: size.w * (1 - f), y: 0, w: size.w * f, h: size.h }
          : tg.edge === 'top'
            ? { x: 0, y: 0, w: size.w, h: size.h * f }
            : { x: 0, y: size.h * (1 - f), w: size.w, h: size.h * f };
    word = tg.edge === 'left' || tg.edge === 'right' ? 'Full height' : 'Full width';
  } else if (tg !== null && target !== undefined) {
    const r = target.rect;
    land =
      tg.zone === 'left'
        ? { ...r, w: r.w / 2 }
        : tg.zone === 'right'
          ? { ...r, x: r.x + r.w / 2, w: r.w / 2 }
          : tg.zone === 'top'
            ? { ...r, h: r.h / 2 }
            : tg.zone === 'bottom'
              ? { ...r, y: r.y + r.h / 2, h: r.h / 2 }
              : r;
    word = ZONE_WORD[tg.zone];
  }
  const zoneOn = (z: Zone) => tg !== null && 'key' in tg && tg.zone === z;
  const guide = (z: Zone, r: Rect) => {
    if (z === 'centre' && 'res' in grab.src) return null;
    const c = { x: r.x + r.w / 2, y: r.y + r.h / 2 };
    const at: Record<Zone, { x: number; y: number }> = {
      left: { x: r.x + 26, y: c.y },
      right: { x: r.x + r.w - 26, y: c.y },
      top: { x: c.x, y: r.y + 52 },
      bottom: { x: c.x, y: r.y + r.h - 26 },
      centre: c,
    };
    const half: Record<Zone, string> = {
      left: 'inset-y-0.5 left-0.5 w-[45%]',
      right: 'inset-y-0.5 right-0.5 w-[45%]',
      top: 'inset-x-0.5 top-0.5 h-[45%]',
      bottom: 'inset-x-0.5 bottom-0.5 h-[45%]',
      centre: 'inset-0.5',
    };
    return (
      <span
        key={z}
        className={cn(
          'absolute size-7 -translate-x-1/2 -translate-y-1/2 rounded-md border bg-surface shadow-sm',
          zoneOn(z) ? 'border-brand' : 'border-input',
        )}
        style={{ left: at[z].x, top: at[z].y }}
      >
        <span className={cn('absolute rounded-[3px]', half[z], zoneOn(z) ? 'bg-brand' : 'bg-input')} />
      </span>
    );
  };
  const edgeOn = (e: Side) => tg !== null && 'edge' in tg && tg.edge === e;
  return (
    <div className="pointer-events-none absolute inset-0 z-40" data-testid="move-overlay">
      {src !== undefined && <div className="absolute bg-background/55" style={px(src.rect)} />}
      {/* The workspace's edges: a drop there spans the whole height or width. */}
      {(['left', 'right', 'top', 'bottom'] as const).map((e) => (
        <span
          key={e}
          className={cn(
            'absolute rounded-full',
            edgeOn(e) ? 'bg-brand' : 'bg-brand/30',
            e === 'left' && 'inset-y-1 left-0 w-1',
            e === 'right' && 'inset-y-1 right-0 w-1',
            e === 'top' && 'inset-x-1 top-0 h-1',
            e === 'bottom' && 'inset-x-1 bottom-0 h-1',
          )}
        />
      ))}
      {target !== undefined && <div className="absolute rounded-lg border-2 border-dashed border-brand/50" style={px(target.rect)} />}
      {land !== null && (
        <div
          className="absolute flex items-center justify-center rounded-lg border-2 border-brand bg-brand/15"
          style={px(land)}
          data-testid="drop-preview"
        >
          <span className="rounded-md bg-brand px-2 py-0.5 text-xs font-medium text-white">{word}</span>
        </div>
      )}
      {target !== undefined && (['left', 'right', 'top', 'bottom', 'centre'] as const).map((z) => guide(z, target.rect))}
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
  if (variant === 'r') return <ChromeR t={t} narrow={narrow}>{children}</ChromeR>;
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

// ---- round 2: the strip with reordering, and the collapsed chrome -----------

/** Reordering a list of workspace entries by drag ([data-ws-id] children of
 * `box`): pointer capture on the entry, an insertion mark, moveWorkspace on
 * release. A press without a move is the entry's click. */
function useReorder(t: Tiling, axis: 'x' | 'y') {
  const box = useRef<HTMLDivElement>(null);
  const [st, setSt] = useState<{ id: string; p0: number; on: boolean; at: number } | null>(null);
  const ref = useRef(st);
  ref.current = st;
  const suppress = useRef(false);
  const tRef = useRef(t);
  tRef.current = t;
  const active = st !== null;
  useEffect(() => {
    if (!active) return;
    const move = (e: PointerEvent) => {
      const s = ref.current;
      if (s === null) return;
      const p = axis === 'x' ? e.clientX : e.clientY;
      const els = [...(box.current?.querySelectorAll<HTMLElement>('[data-ws-id]') ?? [])];
      let at = els.length;
      for (const [i, el] of els.entries()) {
        const r = el.getBoundingClientRect();
        if (p < (axis === 'x' ? r.left + r.width / 2 : r.top + r.height / 2)) {
          at = i;
          break;
        }
      }
      setSt({ ...s, on: s.on || Math.abs(p - s.p0) > 4, at });
    };
    const up = () => {
      const s = ref.current;
      setSt(null);
      if (s === null || !s.on) return;
      suppress.current = true;
      const from = tRef.current.st.l.workspaces.findIndex((w) => w.id === s.id);
      const to = s.at > from ? s.at - 1 : s.at;
      if (to !== from) tRef.current.moveWs(s.id, to);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSt(null);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('keydown', key);
    };
  }, [active, axis]);
  // The insertion mark, from the entries' rectangles.
  let mark: ReactNode = null;
  if (st?.on === true && box.current !== null) {
    const b = box.current.getBoundingClientRect();
    const els = [...box.current.querySelectorAll<HTMLElement>('[data-ws-id]')];
    const el = els[Math.min(st.at, els.length - 1)];
    if (el !== undefined) {
      const r = el.getBoundingClientRect();
      const after = st.at >= els.length;
      mark =
        axis === 'x' ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute w-0.5 rounded-full bg-brand"
            style={{ left: (after ? r.right + 2 : r.left - 3) - b.left + box.current.scrollLeft, top: r.top - b.top, height: r.height }}
            data-testid="reorder-mark"
          />
        ) : (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute h-0.5 rounded-full bg-brand"
            style={{ top: (after ? r.bottom + 1 : r.top - 2) - b.top, left: r.left - b.left, width: r.width }}
            data-testid="reorder-mark"
          />
        );
    }
  }
  return {
    box,
    mark,
    dragging: (id: string) => st?.on === true && st.id === id,
    down: (id: string) => (e: ReactPointerEvent<HTMLElement>) => {
      if (e.button !== 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      setSt({ id, p0: axis === 'x' ? e.clientX : e.clientY, on: false, at: -1 });
    },
    click: (run: () => void) => () => {
      if (suppress.current) {
        suppress.current = false;
        return;
      }
      run();
    },
  };
}

function StripR({
  t,
  itemsFor,
  dialogs,
  full,
  accName,
}: {
  t: Tiling;
  itemsFor: (w: Item) => MenuItem[];
  dialogs: ReactNode;
  full: boolean;
  accName: (w: Item, i: number) => string;
}) {
  const u = useUi();
  const side = u.chrome === 'sidebar';
  const ro = useReorder(t, side ? 'y' : 'x');
  const all = t.st.l.workspaces;
  if (side) {
    return (
      <div ref={ro.box} className="relative flex flex-col gap-0.5" aria-label="Workspaces" role="group" data-testid="workspace-strip">
        {all.map((w, i) => {
          const cur = w.id === t.ws.id;
          return (
            <div
              key={w.id}
              data-ws-id={w.id}
              className={cn(
                'group flex items-center rounded-md',
                cur ? 'bg-muted' : 'hover:bg-muted/60',
                u.dropWs === w.id && 'bg-brand/10 ring-2 ring-brand',
                ro.dragging(w.id) && 'opacity-40',
              )}
            >
              <button
                type="button"
                aria-current={cur ? 'true' : undefined}
                aria-label={accName(w, i)}
                className="flex min-w-0 flex-1 cursor-grab touch-none items-center gap-2 px-2 py-1.5 text-left text-sm active:cursor-grabbing"
                onPointerDown={ro.down(w.id)}
                onClick={ro.click(() => t.switchTo(w.id))}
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
        {ro.mark}
        {dialogs}
      </div>
    );
  }
  return (
    <div ref={ro.box} className="relative flex min-w-0 items-center gap-1 overflow-x-auto" role="tablist" aria-label="Workspaces" data-testid="workspace-strip">
      {all.map((w, i) => {
        const cur = w.id === t.ws.id;
        return (
          <div
            key={w.id}
            data-ws-id={w.id}
            className={cn(
              'flex h-8 shrink-0 items-center rounded-lg border text-sm',
              cur ? 'border-input bg-surface shadow-[0_1px_2px_rgba(12,12,12,0.06)]' : 'border-transparent text-secondary-foreground hover:bg-muted',
              u.dropWs === w.id && 'border-brand bg-brand/10',
              ro.dragging(w.id) && 'opacity-40',
            )}
          >
            <button
              type="button"
              role="tab"
              aria-selected={cur}
              aria-label={accName(w, i)}
              className="flex h-full max-w-56 cursor-grab touch-none items-center gap-2 pl-3 pr-2 active:cursor-grabbing"
              onPointerDown={ro.down(w.id)}
              onClick={ro.click(() => t.switchTo(w.id))}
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
      {ro.mark}
      {dialogs}
    </div>
  );
}

function ViewMenu({ narrow = false }: { narrow?: boolean }) {
  const u = useUi();
  const mark = (on: boolean) => (on ? <CheckIcon aria-hidden="true" /> : <span className="size-4" />);
  const navWord = u.chrome === 'sidebar' ? 'sidebar' : 'navigation';
  const items: MenuItem[] = [
    { label: 'Comfortable', icon: mark(!u.compact), onSelect: () => setUi({ compact: false }) },
    { label: 'Compact', icon: mark(u.compact), onSelect: () => setUi({ compact: true }) },
    ...(narrow
      ? []
      : [
          {
            label: u.nav ? `Hide ${navWord}` : `Show ${navWord}`,
            icon: <SidebarSimpleIcon aria-hidden="true" />,
            onSelect: () => setUi({ nav: !u.nav }),
          },
          { label: u.res ? 'Hide resources' : 'Show resources', icon: mark(u.res), onSelect: () => setUi({ res: !u.res }) },
        ]),
    { label: 'Focus', icon: <ArrowsOutSimpleIcon aria-hidden="true" />, onSelect: () => setUi({ focus: true }) },
  ];
  return (
    <MenuButton size="icon-sm" variant="ghost" aria-label="View" title="View" menuLabel="View" items={items}>
      <EyeIcon aria-hidden="true" />
    </MenuButton>
  );
}

const NAV = [
  { label: 'Home', path: '/', I: HouseIcon },
  { label: 'Apps', path: '/apps', I: AppWindowIcon },
  { label: 'Terminals', path: '/terminals', I: TerminalWindowIcon },
  { label: 'Workspaces', path: '/workspace', I: LayoutIcon },
  { label: 'Machines', path: '/machines', I: HardDrivesIcon },
] as const;

/** Toolbar chrome: the navigation as an icon rail. */
function NavRail() {
  const lem = useLem();
  return (
    <nav aria-label="Main" className="flex w-12 shrink-0 flex-col items-center gap-1 border-r border-border bg-subtle/60 py-3">
      <a
        href="/"
        className="mb-3 flex h-6 items-center"
        onClick={(e) => {
          e.preventDefault();
          navigate('/');
        }}
      >
        <LemLogo className="h-2.5" />
      </a>
      {NAV.map(({ label, path, I }) => (
        <Button
          key={label}
          size="icon-sm"
          variant="ghost"
          aria-label={label}
          title={label}
          aria-current={path === '/workspace' ? 'page' : undefined}
          className={cn(path === '/workspace' && 'bg-muted text-foreground')}
          onClick={() => navigate(path)}
        >
          <I aria-hidden="true" />
        </Button>
      ))}
      <span className="mt-auto" />
      <Button size="icon-sm" variant="ghost" aria-label="Settings & security" title="Settings & security" onClick={() => navigate('/settings')}>
        <GearSixIcon aria-hidden="true" />
      </Button>
      <Button size="icon-sm" variant="ghost" aria-label="Sign out" title="Sign out" onClick={lem.signOut}>
        <SignOutIcon aria-hidden="true" />
      </Button>
    </nav>
  );
}

function SearchButton({ wide = false }: { wide?: boolean }) {
  const dialogs = useDialogs();
  if (!wide)
    return (
      <Button size="icon-sm" variant="ghost" aria-label="Search" title="Search" onClick={() => dialogs.open({ kind: 'search' })}>
        <MagnifyingGlassIcon aria-hidden="true" />
      </Button>
    );
  return (
    <Button variant="outline" size="sm" className="w-44 justify-start text-muted-foreground" onClick={() => dialogs.open({ kind: 'search' })}>
      <MagnifyingGlassIcon aria-hidden="true" />
      Search
      <Kbd aria-hidden="true" className="ml-auto">
        {modShortcut('K')}
      </Kbd>
    </Button>
  );
}

function CreateButton({ wide = false }: { wide?: boolean }) {
  const dialogs = useDialogs();
  return (
    <Button size={wide ? 'sm' : 'icon-sm'} aria-label="Create" title="Create" onClick={() => dialogs.open({ kind: 'create' })}>
      <PlusIcon aria-hidden="true" />
      {wide && 'Create'}
    </Button>
  );
}

/** Toolbar chrome: one row with the workspaces, Search, Create and View. */
function Toolbar({ t }: { t: Tiling }) {
  const u = useUi();
  return (
    <div className={cn('flex h-11 shrink-0 items-center gap-1.5 px-2', u.compact && 'border-b border-border bg-subtle/60')} data-testid="toolbar">
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={u.nav ? 'Hide navigation' : 'Show navigation'}
        title={u.nav ? 'Hide navigation' : 'Show navigation'}
        onClick={() => setUi({ nav: !u.nav })}
      >
        <SidebarSimpleIcon aria-hidden="true" />
      </Button>
      <div className="min-w-0 flex-1">
        <Strip variant="r" t={t} narrow={false} />
      </div>
      <SearchButton wide />
      <CreateButton wide />
      <ViewMenu />
    </div>
  );
}

/** Sidebar chrome: the sidebar is the strip; no top bar. */
function WsSidebar({ t }: { t: Tiling }) {
  const lem = useLem();
  const { user } = lem.session;
  return (
    <aside className="flex w-60 shrink-0 flex-col border-r border-border bg-subtle/60" data-testid="ws-sidebar">
      <div className="flex h-12 shrink-0 items-center gap-0.5 pr-2 pl-4">
        <a
          href="/"
          className="flex items-center"
          onClick={(e) => {
            e.preventDefault();
            navigate('/');
          }}
        >
          <LemLogo className="h-4" />
        </a>
        <span className="ml-auto" />
        <SearchButton />
        <ViewMenu />
        <Button size="icon-sm" variant="ghost" aria-label="Hide sidebar" title="Hide sidebar" onClick={() => setUi({ nav: false })}>
          <SidebarSimpleIcon aria-hidden="true" />
        </Button>
      </div>
      <div className="px-3 pb-2">
        <CreateButton wide />
      </div>
      <nav aria-label="Main" className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-3 py-1">
        {NAV.filter((n) => n.path !== '/workspace' && n.path !== '/machines').map(({ label, path, I }) => (
          <NavLink key={label} variant="side" path={path} current={false} icon={I}>
            {label}
          </NavLink>
        ))}
        <div className="flex items-center justify-between pt-4 pr-0.5 pb-1 pl-2.5">
          <Eyebrow>Workspaces</Eyebrow>
          <button
            type="button"
            className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label="New workspace"
            title="New workspace"
            onClick={t.create}
          >
            <PlusIcon className="size-3.5" aria-hidden="true" />
          </button>
        </div>
        <Strip variant="r" t={t} narrow={false} />
        <Eyebrow className="px-2.5 pt-5 pb-1.5">Infrastructure</Eyebrow>
        <NavLink variant="side" path="/machines" current={false} icon={HardDrivesIcon}>
          Machines
        </NavLink>
      </nav>
      <div className="flex shrink-0 flex-col gap-1 border-t border-border px-3 pt-2 pb-3">
        <NavLink variant="side" path="/settings" current={false} icon={GearSixIcon}>
          Settings &amp; security
        </NavLink>
        <div className="flex items-center gap-2.5 rounded-lg px-1.5 py-1">
          <span aria-hidden="true" className="grid size-7 shrink-0 place-items-center rounded-full bg-highlight text-[11px] font-semibold">
            {user.name.trim().slice(0, 1).toUpperCase()}
          </span>
          <span className="min-w-0 flex-1 truncate text-sm font-medium">{user.name}</span>
          <Button size="icon-sm" variant="ghost" aria-label="Sign out" title="Sign out" onClick={lem.signOut}>
            <SignOutIcon aria-hidden="true" />
          </Button>
        </div>
      </div>
    </aside>
  );
}

/** Sidebar chrome, hidden: a thin edge with the way back and the workspaces' numbers. */
function EdgeBar({ t }: { t: Tiling }) {
  const u = useUi();
  return (
    <div className="flex w-11 shrink-0 flex-col items-center gap-1 border-r border-border bg-subtle/60 py-2" data-testid="edge-bar">
      <Button size="icon-sm" variant="ghost" aria-label="Show sidebar" title="Show sidebar" onClick={() => setUi({ nav: true })}>
        <SidebarSimpleIcon aria-hidden="true" />
      </Button>
      <SearchButton />
      <span className="my-1 h-px w-6 bg-border" />
      {t.st.l.workspaces.map((w, i) => (
        <button
          key={w.id}
          type="button"
          data-ws-id={w.id}
          aria-label={t.label(w)}
          title={t.label(w)}
          onClick={() => t.switchTo(w.id)}
          className={cn(
            'grid size-7 place-items-center rounded-md font-mono text-xs',
            w.id === t.ws.id ? 'bg-foreground text-background' : 'text-secondary-foreground hover:bg-muted',
            u.dropWs === w.id && 'ring-2 ring-brand',
          )}
        >
          {i + 1}
        </button>
      ))}
    </div>
  );
}

/** The resources, as a source of drags onto a pane's edge (or the workspace's). */
function ResPanel() {
  const listing = useResourceGroups('');
  return (
    <aside aria-label="Resources" className="flex w-52 shrink-0 flex-col gap-2 overflow-y-auto border-l border-border bg-subtle/60 p-2" data-testid="res-panel">
      <div className="flex items-center justify-between pl-1">
        <Eyebrow>Resources</Eyebrow>
        <Button size="icon-sm" variant="ghost" aria-label="Hide resources" title="Hide resources" onClick={() => setUi({ res: false })}>
          <XIcon aria-hidden="true" />
        </Button>
      </div>
      {listing.groups.map((g) => (
        <div key={g.machine.machine_id} className="flex flex-col gap-0.5">
          <p className="px-2 text-xs text-muted-foreground">{g.machine.alias}</p>
          <ul aria-label={g.machine.alias} className="flex flex-col gap-0.5">
            {g.items.map((item) => {
              const I = item.ref.kind === 'terminal' ? TerminalWindowIcon : AppWindowIcon;
              return (
                <li key={item.ref.id}>
                  <button
                    type="button"
                    className="flex w-full cursor-grab touch-none items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted active:cursor-grabbing"
                    onPointerDown={(e) => {
                      if (e.button !== 0) return;
                      e.currentTarget.setPointerCapture(e.pointerId);
                      startGrab?.({ src: { res: { machine: g.machine, item } }, name: item.label, x0: e.clientX, y0: e.clientY });
                    }}
                    data-res={item.label}
                  >
                    <I className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </aside>
  );
}

function ExitFocus() {
  return (
    <Button
      size="icon-sm"
      variant="outline"
      className="absolute right-2 bottom-2 z-50 opacity-70 shadow-sm hover:opacity-100 focus-visible:opacity-100"
      aria-label="Exit focus"
      title="Exit focus"
      onClick={() => setUi({ focus: false })}
      data-testid="exit-focus"
    >
      <ArrowsInSimpleIcon aria-hidden="true" />
    </Button>
  );
}

/** The phone: one bar, the workspace menu first. */
function PhoneBar({ t }: { t: Tiling }) {
  const lem = useLem();
  const navItems: MenuItem[] = [
    ...NAV.map(({ label, path, I }) => ({ label, icon: <I aria-hidden="true" />, onSelect: () => navigate(path) })),
    { label: 'Settings & security', icon: <GearSixIcon aria-hidden="true" />, onSelect: () => navigate('/settings') },
    { label: 'Sign out', icon: <SignOutIcon aria-hidden="true" />, onSelect: lem.signOut },
  ];
  return (
    <div className="flex shrink-0 items-center gap-1 border-b border-border bg-subtle/60 px-2 py-1.5 pt-[calc(env(safe-area-inset-top)+0.375rem)]" data-testid="phone-bar">
      <div className="min-w-0 flex-1">
        <Strip variant="r" t={t} narrow />
      </div>
      <SearchButton />
      <CreateButton />
      <ViewMenu narrow />
      <MenuButton size="icon-sm" variant="ghost" aria-label="Navigation" title="Navigation" menuLabel="Navigation" items={navItems}>
        <SidebarSimpleIcon aria-hidden="true" />
      </MenuButton>
    </div>
  );
}

function ChromeR({ t, narrow, children }: { t: Tiling; narrow: boolean; children: ReactNode }) {
  const u = useUi();
  const side = u.chrome === 'sidebar';
  const show = !u.focus;
  // One tree for every state, so the panes (and their frames) are never
  // remounted when the chrome changes around them.
  return (
    <div className="relative flex min-h-0 flex-1">
      {show && !narrow && (side ? u.nav ? <WsSidebar t={t} /> : <EdgeBar t={t} /> : u.nav && <NavRail />)}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {show && (narrow ? <PhoneBar t={t} /> : !side && <Toolbar t={t} />)}
        <div className={cn('flex min-h-0 min-w-0 flex-1 flex-col', show && !u.compact && (narrow || side ? 'p-2' : 'p-2 pt-0'))}>{children}</div>
      </div>
      {show && !narrow && u.res && <ResPanel />}
      {u.focus && <ExitFocus />}
    </div>
  );
}

export const useStableSlots = (tabs: readonly Tab[]) => useMemo(() => [...tabs].sort((a, b) => a.seq - b.seq), [tabs]);
