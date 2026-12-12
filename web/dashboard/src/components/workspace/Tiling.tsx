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
 * The tiling (ADR-0015 §5): the current workspace's panes, placed from its
 * tree (runtime/layout/tile.ts) in one container, with LEM_PANES on.
 *
 * One container holds, in this order: the headers (tree order), every tab's
 * frame slot (creation order, never moved, re-parented or re-created by any
 * layout action: only its rectangle changes, or it is hidden), the state
 * cards and the empty pane, the dividers, and while a drag is under way the
 * cover and the outline of where the pane lands.
 *
 * Pointer (§5.2). Every drag (a header, a divider, the empty pane's list, the
 * workspace list) has all three parts of the cover: pointer capture on its
 * handle (tiling/drag.ts capture), the cover over everything from its first
 * move (coverUp), and no slot taking the pointer from the press on
 * (slotsOff). And the settle: after any shown slot's rectangle changes,
 * whatever the cause, no slot takes the pointer until no press is down and
 * SETTLE_MS have passed. The document from another device waits for the drag
 * (hold 'drag').
 *
 * Dividers resize live (§5.2 as amended at step 3): the panes follow the
 * pointer, while each terminal's frame keeps the size it had (held) until
 * the pointer rests REST_MS or is released, so its engine is told once per
 * rest, not at every step.
 */

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import type { InventoryItem, MachineSummary } from '@/api/types';
import { useLem } from '@/app-context';
import { closeMenus, menusSettled } from '@/components/ui/menu';
import { cn } from '@/lib/utils';
import { canSplit, keyOf, parentOf, type Side } from '@/runtime/layout/ops';
import { leaves } from '@/runtime/layout/model';
import {
  bodyOf,
  dragWeights,
  edgeAt,
  edgeLanding,
  FIT,
  fits,
  keyWeights,
  landing,
  pad,
  placed,
  spansEdge,
  tile,
  withWeights,
  zoneAt,
  type Divider,
  type Rect,
  type Tile,
  type Zone,
} from '@/runtime/layout/tile';
import { WorkspaceFull, accessEnded, type Tab, type Tiles, type WorkspaceView } from '@/runtime/workspace';
import { FrameSlot, PaneState, giveTab, type BesideAction } from './Panes';
import { EmptyPane, PaneHeader, PhoneBar, type PaneActions, type PaneTone } from './PaneHeader';
import {
  DRAG_START,
  capture,
  captureMarks,
  setDragPhase,
  mayGiveBack,
  setDropWorkspace,
  startsGesture,
  takeKeys,
  tapGive,
  track,
  useDragPhase,
  workspaceAt,
} from './tiling/drag';
import { usePaneMode } from './tiling/pane-mode';
import { useViewPrefs } from './tiling/view-prefs';
import { paneName, paneStatus } from './keys';
import { workspaceLabel } from './WorkspaceList';

/** How long after the last change and the last press no slot takes the pointer (§5.2). */
export const SETTLE_MS = 300;
/** How long the pointer rests on a moving divider before the terminals follow. */
export const REST_MS = 250;
/** How long after the last arrow key on a divider its sizes are kept (§5.2). */
export const KEY_COMMIT_MS = 300;

const px = (r: Rect): CSSProperties => ({ left: r.x, top: r.y, width: r.w, height: r.h });

function useMedia(q: string): boolean {
  const [on, setOn] = useState(() => {
    try {
      return window.matchMedia(q).matches;
    } catch {
      return false;
    }
  });
  useEffect(() => {
    let m: MediaQueryList;
    try {
      m = window.matchMedia(q);
    } catch {
      return;
    }
    const fn = () => setOn(m.matches);
    m.addEventListener('change', fn);
    return () => m.removeEventListener('change', fn);
  }, [q]);
  return on;
}

function useSize(el: RefObject<HTMLElement | null>): { w: number; h: number } {
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const e = el.current;
    if (e === null) return;
    const read = () =>
      setSize((s) =>
        s.w === e.clientWidth && s.h === e.clientHeight ? s : { w: e.clientWidth, h: e.clientHeight },
      );
    read();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(read);
    ro.observe(e);
    return () => ro.disconnect();
  }, [el]);
  return size;
}

/** Whether a press is down in the dashboard's own document, and when the
 * last one ended (the settle's clock). */
function usePresses(): { down: RefObject<boolean>; ended: RefObject<number> } {
  const down = useRef(false);
  const ended = useRef(0);
  useEffect(() => {
    const on = () => {
      down.current = true;
    };
    const off = () => {
      if (down.current) ended.current = performance.now();
      down.current = false;
    };
    window.addEventListener('pointerdown', on, true);
    window.addEventListener('pointerup', off, true);
    window.addEventListener('pointercancel', off, true);
    window.addEventListener('blur', off);
    return () => {
      window.removeEventListener('pointerdown', on, true);
      window.removeEventListener('pointerup', off, true);
      window.removeEventListener('pointercancel', off, true);
      window.removeEventListener('blur', off);
    };
  }, []);
  return { down, ended };
}

/** Where a dragged pane or resource would land. */
type Target = { edge: Side } | { key: string; zone: Zone } | { ws: string };

/** Who had the keys when a drag began, and the guard's mark then. */
interface Had {
  tab: string | null;
  mark: number;
}

interface Grab {
  src: { pane: string } | { res: { machine: MachineSummary; item: InventoryItem } };
  name: string;
  x: number;
  y: number;
  target: Target | null;
}

const ZONE_WORD: Record<Zone, string> = {
  left: 'Left',
  right: 'Right',
  top: 'Above',
  bottom: 'Below',
  centre: 'Swap',
};
const EDGE_WORD: Record<Side, string> = {
  left: 'Full height, left',
  right: 'Full height, right',
  top: 'Full width, top',
  bottom: 'Full width, bottom',
};

export function Tiling({
  view,
  tiles,
  slots,
  visible,
  narrow,
  keys,
  granted,
  tried,
  onGive,
  onFull,
  beside,
  said,
  typing = false,
}: {
  view: WorkspaceView;
  tiles: Tiles;
  /** Every tab, in creation order. */
  slots: readonly Tab[];
  visible: boolean;
  narrow: boolean;
  /** The frame with the keys (the focus guard's), and the one given them. */
  keys: string | null;
  granted: string | null;
  /** The pane the keys line marks. */
  tried: string | null;
  onGive: () => void;
  onFull: (tab: Tab) => void;
  beside: (tab: Tab) => BesideAction;
  said: (s: string) => void;
  /** Typing in a terminal on a phone, the keyboard up (AppShell,
   * chromeAway): the phone bar steps aside so the terminal and its key bar
   * keep the room; the pane header stays. */
  typing?: boolean;
}) {
  const { workspace } = useLem();
  const [prefs, setPrefs] = useViewPrefs();
  const coarse = useMedia('(pointer: coarse)');
  const full = view.full === null ? null : (slots.find((t) => t.id === view.full) ?? null);
  const focusStyle = prefs.focus && !narrow;
  const compact = prefs.style === 'compact' || focusStyle;
  const gap = narrow ? 0 : compact ? 4 : 8;
  // §5.2: the divider takes the pointer 8 px wide on a fine pointer, 24 on a
  // coarse one, whatever its visible gap.
  const hit = coarse ? 24 : 8;
  const headDefault = compact ? 24 : 32;
  const box = useRef<HTMLDivElement>(null);
  const size = useSize(box);
  const dragNow = useDragPhase();
  const presses = usePresses();

  // A divider being moved (live) or stepped with the keys (until committed).
  const [slide, setSlide] = useState<{ div: Divider; weights: number[] } | null>(null);
  const [held, setHeld] = useState<ReadonlyMap<string, { w: number; h: number }> | null>(null);
  const [grab, setGrab] = useState<Grab | null>(null);
  const [heads, setHeads] = useState<ReadonlyMap<string, number>>(new Map());

  const all: Rect = { x: 0, y: 0, w: size.w, h: size.h };
  const model = tiles.current.root;
  const root = slide === null ? model : withWeights(model, slide.div.path, slide.weights);
  const cramped = !narrow && size.w > 0 && !fits(model, all, gap);
  useEffect(() => workspace.setCramped(cramped), [cramped, workspace]);
  const one = narrow || cramped;
  const keysHere = leaves(model).map(keyOf);
  const multi = keysHere.length > 1;
  // What is drawn: full screen, the zoomed pane, the selected one (narrow or
  // cramped), or the tree.
  const laid =
    full !== null
      ? { tiles: [soloTile(full.id, all)], dividers: [] as Divider[] }
      : tiles.zoom !== null
        ? { tiles: [soloTile(tiles.zoom, all)], dividers: [] as Divider[] }
        : one
          ? { tiles: [soloTile(tiles.selected, all)], dividers: [] as Divider[] }
          : tile(root, all, gap, hit, FIT);
  const shownTiles = visible ? laid.tiles : [];
  // Pane mode (§6.4): the keys are the dashboard's; the selected pane is
  // the one Enter gives them to.
  const paneMode = usePaneMode({
    workspace,
    tiles,
    slots,
    visible,
    full: full !== null,
    box,
    actionsOf: (key, tab) => actionsOf(key, tab),
    giveKeys: (key) => giveKeys(key),
  });
  const chosen = paneMode === null ? null : tiles.selected;
  // Pane mode's status, in the selected pane's own header (no pane's header
  // or bar is covered): what Enter does there.
  const status = (() => {
    if (paneMode === null) return null;
    const t = chosen === '' ? null : (slots.find((x) => x.id === chosen) ?? undefined);
    return {
      text: paneStatus(t, t != null && t.idle === null && !accessEnded(t)),
      name: paneName(t),
      guest: t != null && t.guest !== undefined,
      level: paneMode.entry === 'd' ? ('full' as const) : ('limited' as const),
    };
  })();
  // The ring follows the keys' holder (§6.2), never the selection: in pane
  // mode the keys are the dashboard's, so no pane has it. The pane with the
  // keys is told apart only among others shown; alone (a phone, one pane)
  // it is drawn as any pane. The selection has its own, quieter mark.
  const marks = shownTiles.length > 1 && shownTiles.some((t) => t.key !== '' && t.key === keys);
  const toneOf = (key: string): PaneTone =>
    chosen !== null && shownTiles.length > 1
      ? key === chosen
        ? 'selected'
        : 'dim'
      : !marks
        ? 'plain'
        : key === keys
          ? 'active'
          : 'dim';
  const padding = one || full !== null ? 0 : pad(gap, hit);
  const headOf = (key: string): number => (full !== null ? 0 : (heads.get(key) ?? headDefault));
  const bodyRect = (t: Tile): Rect => bodyOf(t.rect, headOf(t.key));
  /** Where the frame is in the body: less the padding on the sides that border a divider. */
  const frameRect = (t: Tile): Rect => {
    const b = bodyRect(t);
    const l = t.inner.left ? padding : 0;
    const r = t.inner.right ? padding : 0;
    const top = t.inner.top ? padding : 0;
    const bot = t.inner.bottom ? padding : 0;
    return { x: b.x + l, y: b.y + top, w: Math.max(0, b.w - l - r), h: Math.max(0, b.h - top - bot) };
  };
  const tileOf = new Map(shownTiles.map((t) => [t.key, t]));
  const latest = useRef({ shownTiles, frameRect, all, model, slots, keys, gap, one });
  latest.current = { shownTiles, frameRect, all, model, slots, keys, gap, one };

  // The settle (§5.2): any change of a shown slot's rectangle, whatever its
  // cause, takes the pointer from every slot until no press is down and
  // SETTLE_MS have passed.
  const sig = shownTiles
    .filter((t) => t.key !== '')
    .map((t) => {
      const f = frameRect(t);
      return `${t.key}:${f.x},${f.y},${f.w},${f.h}`;
    })
    .join('|');
  // Where the headers are, which a menu is placed from: the same but the
  // heights. A change of heights alone (the on-screen keyboard coming or
  // going) moves no header, so it leaves an open menu where it was.
  const headsAt = shownTiles
    .filter((t) => t.key !== '')
    .map((t) => {
      const f = frameRect(t);
      return `${t.key}:${f.x},${f.y},${f.w}`;
    })
    .join('|');
  const [settling, setSettling] = useState(false);
  const changed = useRef(0);
  const before = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (before.current === sig) return;
    const first = before.current === null;
    before.current = sig;
    if (first) return;
    changed.current = performance.now();
    setSettling(true);
  }, [sig]);
  useEffect(() => {
    if (!settling) return;
    let timer = 0;
    const check = () => {
      const quiet = performance.now() - Math.max(changed.current, presses.ended.current);
      if (!presses.down.current && quiet >= SETTLE_MS) setSettling(false);
      else timer = window.setTimeout(check, presses.down.current ? 50 : SETTLE_MS - quiet);
    };
    timer = window.setTimeout(check, SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [settling, sig, presses]);

  // A menu (ui/menu.tsx) closes at a drag's press, a change of where the
  // shown slots are (not of their heights alone: see headsAt) and a
  // workspace switch: it was placed from where its button was. While one is
  // open, and through the settle after it, no frame slot takes the pointer
  // (FrameSlot) and a press on a header's handle does nothing (onPress
  // below); the headers' buttons still work, so a press on another More
  // closes one menu and opens the other.
  useEffect(() => {
    if (dragNow !== null) closeMenus();
  }, [dragNow]);
  useEffect(() => {
    closeMenus();
  }, [headsAt, tiles.current.id]);

  // The cover's parts that are the view's (§5.2): the cover, from a drag's
  // first move; no slot taking the pointer, from its press and through the settle.
  const coverUp = dragNow === 'move';
  const slotsOff = dragNow !== null || settling;
  // And the headers through the settle: a press on a header gives its pane
  // the keys, and one that a change moved under the pointer is not the one
  // the user meant (review of #305, S2-1).
  const headOff = settling;

  // The gesture under way from this view: given up if the view goes.
  const gesture = useRef<(() => void) | null>(null);
  useEffect(() => () => gesture.current?.(), []);

  /** The terminals' frame sizes now (held while a divider moves). */
  const sizesNow = (): ReadonlyMap<string, { w: number; h: number }> => {
    const l = latest.current;
    return new Map(
      l.shownTiles.flatMap((t) => {
        const tab = l.slots.find((x) => x.id === t.key);
        if (tab?.ref.kind !== 'terminal') return [];
        const f = l.frameRect(t);
        return [[t.key, { w: f.w, h: f.h }] as const];
      }),
    );
  };

  /** A drag's first move: the cover goes up, and the keys come to the
   * Workspace, so Escape (which ends a drag) is the dashboard's and never
   * reaches a frame (the implementer's reading of §5.2). Returns the tab
   * that had them, given them back by dragEnds. */
  const dragStarts = (): Had => {
    const had = { tab: latest.current.keys, mark: workspace.autoMark };
    setDragPhase('move');
    takeKeys(box.current);
    return had;
  };
  const dragEnds = (had: Had | null) => {
    if (had === null) return;
    const tab = had.tab === null ? undefined : latest.current.slots.find((t) => t.id === had.tab);
    if (tab === undefined || tab.idle !== null) return;
    const back = mayGiveBack({
      had: had.tab,
      shown: workspace.shownPanes(),
      ended: accessEnded(tab),
      markThen: had.mark,
      markNow: workspace.autoMark,
    });
    if (!back) return;
    giveTab(tab, onGive);
  };

  // ---- dividers ------------------------------------------------------------
  const pressDivider = (e: ReactPointerEvent<HTMLDivElement>, d: Divider) => {
    if (!startsGesture(e)) return;
    e.preventDefault();
    capture(e.currentTarget, e.pointerId);
    const row = d.dir === 'row';
    const start = row ? e.clientX : e.clientY;
    let moved = false;
    let had: Had | null = null;
    let delta = 0;
    let rest = 0;
    // The gesture first (it gives up one under way, whose end clears its
    // own state), then this one's held sizes.
    gesture.current = track(e.pointerId, {
      hold: (on) => workspace.hold(on, 'drag'),
      move: (m) => {
        delta = (row ? m.clientX : m.clientY) - start;
        if (!moved && Math.abs(delta) <= DRAG_START) return;
        if (!moved) had = dragStarts();
        moved = true;
        setSlide({ div: d, weights: dragWeights(d, delta) });
        // The terminals follow once the pointer rests: one resize per rest.
        window.clearTimeout(rest);
        rest = window.setTimeout(() => setHeld(sizesNow()), REST_MS);
      },
      end: (apply) => {
        window.clearTimeout(rest);
        setHeld(null);
        setSlide(null);
        if (apply && moved) workspace.resize(d.path, dragWeights(d, delta));
        if (moved) dragEnds(had);
      },
    });
    setHeld(sizesNow());
  };
  const keyTimer = useRef(0);
  const keyDivider = (e: ReactKeyboardEvent<HTMLDivElement>, d: Divider) => {
    const row = d.dir === 'row';
    const k =
      e.key === (row ? 'ArrowLeft' : 'ArrowUp')
        ? 'back'
        : e.key === (row ? 'ArrowRight' : 'ArrowDown')
          ? 'forward'
          : e.key === 'Home'
            ? 'home'
            : e.key === 'End'
              ? 'end'
              : null;
    if (k === null) return;
    e.preventDefault();
    const stepping = slide !== null && slide.div.path.join('.') === d.path.join('.');
    const now = stepping ? slide.weights : d.weights;
    const weights = keyWeights({ index: d.index, weights: now, sizes: d.sizes, mins: d.mins }, k);
    // The terminals keep their size while the keys step, and take the new
    // one when it is committed: one engine resize, not one a press (review
    // of #305, S3-4).
    if (!stepping) setHeld(sizesNow());
    setSlide({ div: d, weights });
    window.clearTimeout(keyTimer.current);
    keyTimer.current = window.setTimeout(() => {
      setHeld(null);
      setSlide(null);
      workspace.resize(d.path, weights);
    }, KEY_COMMIT_MS);
  };
  useEffect(() => () => window.clearTimeout(keyTimer.current), []);

  // ---- moving a pane, or a resource in -------------------------------------
  const targetAt = (x: number, y: number, src: Grab['src']): Target | null => {
    const l = latest.current;
    const ws = workspaceAt(x, y);
    if (ws !== null) return 'pane' in src && ws !== tiles.current.id ? { ws } : null;
    const b = box.current?.getBoundingClientRect();
    if (b === undefined) return null;
    const lx = x - b.left;
    const ly = y - b.top;
    const mine = 'pane' in src ? src.pane : null;
    // A drop that would leave a pane below the fit rule's least is no drop
    // here: a drag never turns tiled panes into one at a time.
    const room = (to: { edge: Side } | { beside: string; side: Side }) =>
      l.one || fits(placed(l.model, mine, to), l.all, l.gap);
    const edge = edgeAt(l.all, lx, ly);
    if (edge !== null && l.shownTiles.length > 1 && (mine === null || !spansEdge(l.model, mine, edge)))
      return room({ edge }) ? { edge } : null;
    const t = l.shownTiles.find(
      (o) =>
        o.key !== mine &&
        lx >= o.rect.x &&
        lx <= o.rect.x + o.rect.w &&
        ly >= o.rect.y &&
        ly <= o.rect.y + o.rect.h,
    );
    if (t === undefined) return null;
    const zone = zoneAt(t.rect, lx, ly);
    // A resource has no pane to swap: only the empty pane's centre takes it.
    if (zone === 'centre' && mine === null && t.key !== '') return null;
    if (zone !== 'centre' && !room({ beside: t.key, side: zone })) return null;
    return { key: t.key, zone };
  };
  const startGrab = (
    e: ReactPointerEvent<HTMLElement>,
    src: Grab['src'],
    name: string,
    click: () => void,
  ) => {
    capture(e.currentTarget, e.pointerId);
    const x0 = e.clientX;
    const y0 = e.clientY;
    let on = false;
    let had: Had | null = null;
    let target: Target | null = null;
    gesture.current = track(e.pointerId, {
      hold: (on) => workspace.hold(on, 'drag'),
      move: (m) => {
        if (!on && Math.hypot(m.clientX - x0, m.clientY - y0) <= DRAG_START) return;
        if (!on) had = dragStarts();
        on = true;
        target = targetAt(m.clientX, m.clientY, src);
        setDropWorkspace(target !== null && 'ws' in target ? target.ws : null);
        setGrab({ src, name, x: m.clientX, y: m.clientY, target });
      },
      end: (apply) => {
        setGrab(null);
        setDropWorkspace(null);
        if (on) dragEnds(had);
        if (!apply) return;
        if (!on) click();
        else if (target !== null) drop(src, target, name);
      },
    });
  };
  const drop = (src: Grab['src'], t: Target, name: string) => {
    if ('pane' in src) {
      const p = src.pane;
      const why =
        'ws' in t
          ? workspace.movePane(p, { workspace: t.ws })
          : 'edge' in t
            ? workspace.movePane(p, { edge: t.edge })
            : t.zone === 'centre'
              ? workspace.movePane(p, { swap: t.key })
              : workspace.movePane(p, { beside: t.key, side: t.zone });
      if (why === null) said(`${name} moved.`);
      return;
    }
    const { machine, item } = src.res;
    const at =
      'edge' in t
        ? { edge: t.edge }
        : 'key' in t && t.zone !== 'centre'
          ? { beside: t.key, side: t.zone }
          : undefined;
    workspace.open(machine.machine_id, machine.alias, item, 'auto', at).catch((e: unknown) => {
      if (e instanceof WorkspaceFull || (e instanceof DOMException && e.name === 'AbortError')) return;
      throw e;
    });
  };

  /** The pane's frame gets the keys: the user's own act (a click on its header, Enter). */
  const giveKeys = (key: string) => {
    workspace.select(key);
    const tab = slots.find((t) => t.id === key);
    if (tab?.idle === null) giveTab(tab, onGive);
  };

  // ---- the actions of a header ----------------------------------------------
  const others = tiles.workspaces.filter((w) => w.id !== tiles.current.id);
  const splitOk = canSplit(tiles.current) === null;
  const actionsOf = (key: string, tab: Tab | null): PaneActions => {
    const sides: Side[] = ['left', 'right', 'top', 'bottom'];
    const nudge: Partial<Record<Side, () => void>> = {};
    if (tab !== null && !narrow && tiles.zoom === null)
      for (const s of sides) if (workspace.canNudge(key, s)) nudge[s] = () => void workspace.nudge(key, s);
    // A split the box could not fit is off, as such a drop is (targetAt).
    const canSplitTo = (side: Side) =>
      splitOk && (one || fits(placed(model, null, { beside: key, side }), all, gap));
    return {
      canSplit: canSplitTo,
      // Split and Zoom take no press within a menu's settle: a double
      // click's second on an item lying over this header (no layout action
      // is bound to a double click, §5.2).
      split: (side) => {
        if (tab !== null && menusSettled() && canSplitTo(side)) workspace.splitPane(tab.id, side);
      },
      zoomed: tiles.zoom === key,
      zoom:
        tab === null || (!multi && tiles.zoom === null)
          ? null
          : () => {
              if (menusSettled()) workspace.zoom(tiles.zoom === key ? null : key);
            },
      close: () => void workspace.closeLeaf(key),
      even: !narrow && parentOf(model, key) !== null ? () => void workspace.evenSizes(key) : null,
      nudge,
      moveTo:
        tab === null
          ? []
          : others.map((w) => ({
              label: workspaceLabel(w, view.tabs),
              run: () => void workspace.movePane(key, { workspace: w.id }),
            })),
      moveNew: tab === null || !multi ? null : () => void workspace.movePane(key, { newWorkspace: true }),
      full: tab === null ? null : () => onFull(tab),
      beside: tab === null || tab.guest !== undefined ? null : beside(tab),
    };
  };
  // Focus: its exit in the header of the pane at the top right.
  const topRight = focusStyle
    ? shownTiles.reduce<Tile | null>(
        (best, t) =>
          best === null || t.rect.y < best.rect.y || (t.rect.y === best.rect.y && t.rect.x > best.rect.x)
            ? t
            : best,
        null,
      )
    : null;

  const src = grab === null ? null : 'pane' in grab.src ? grab.src.pane : null;
  return (
    <div className={cn('flex min-h-0 min-w-0 flex-1 flex-col', full !== null && 'p-0')}>
      {/* A phone, or a workspace the fit rule shows one pane at a time: the
          panes as chips (and on a phone the menus); not while typing. */}
      {(narrow || cramped) && full === null && tiles.zoom === null && !typing && (
        <PhoneBar tiles={tiles} menus={narrow} settling={settling} />
      )}
      <div
        ref={box}
        className={cn('relative min-h-0 flex-1', compact && !narrow && full === null && 'bg-border')}
        data-testid="panes"
        data-style={focusStyle ? 'focus' : prefs.style}
        data-dragging={dragNow ?? undefined}
        data-settling={settling ? 'true' : undefined}
        data-cramped={cramped ? 'true' : undefined}
        data-pane-mode={paneMode?.entry}
      >
        {/* The headers, first and in tree order. */}
        {full === null &&
          shownTiles.map((t) => {
            const tab = t.key === '' ? null : (view.tabs.find((x) => x.id === t.key) ?? null);
            return (
              <PaneHeader
                key={`head-${t.key || 'empty'}`}
                tab={tab}
                a={actionsOf(t.key, tab)}
                style={{ left: t.rect.x, top: t.rect.y, width: t.rect.w, minHeight: headDefault }}
                compact={compact}
                narrow={narrow}
                keyed={tab !== null && tab.id === keys}
                tone={toneOf(t.key)}
                paneStatus={t.key === chosen ? status : null}
                tried={tab !== null && tab.id === tried}
                shown={visible}
                width={t.rect.w}
                inert={headOff}
                exitFocus={
                  topRight !== null && topRight.key === t.key ? () => setPrefs({ focus: false }) : null
                }
                onHeight={(h) => setHeads((m) => (m.get(t.key) === h ? m : new Map(m).set(t.key, h)))}
                onEnter={() => giveKeys(t.key)}
                onPress={(e) => {
                  // A press that closes a menu, or a double click's second
                  // landing where one was: not a press on this header.
                  if (!menusSettled()) return;
                  if (narrow || tab === null) {
                    // A phone's header: no drag; a mouse at its press, a
                    // touch at its lift, as a cover (tapGive).
                    tapGive(e, () => giveKeys(t.key));
                    return;
                  }
                  startGrab(e, { pane: t.key }, tab.label, () => giveKeys(t.key));
                }}
              />
            );
          })}
        {/* Every frame's slot, in creation order: never moved. */}
        {slots.map((tab) => {
          const t = tileOf.get(tab.id);
          if (t === undefined)
            return (
              <FrameSlot
                key={tab.id}
                tab={tab}
                place="hidden"
                bare={false}
                keys={tab.id === keys}
                covered={tab.id !== granted}
                onGive={onGive}
              />
            );
          const b = bodyRect(t);
          const f = frameRect(t);
          const h = held?.get(tab.id) ?? null;
          return (
            <FrameSlot
              key={tab.id}
              tab={tab}
              place=""
              bare={full !== null}
              keys={tab.id === keys}
              covered={tab.id !== granted}
              onGive={() => {
                onGive();
                workspace.select(tab.id);
              }}
              tiled={{
                style: {
                  ...px(b),
                  paddingLeft: f.x - b.x,
                  paddingTop: f.y - b.y,
                  paddingRight: b.x + b.w - (f.x + f.w),
                  paddingBottom: b.y + b.h - (f.y + f.h),
                },
                // A phone draws the same card as a desktop: its header's
                // border goes on round the body.
                edge: compact || full !== null,
                share: tab.guest !== undefined,
                active: toneOf(tab.id) === 'active',
                off: slotsOff,
                held: h,
              }}
            />
          );
        })}
        {/* Compact: no borders, so the active pane's ink line and a share's
            sky border are drawn over the body's edge, taking no pointer. */}
        {compact &&
          full === null &&
          shownTiles.map((t) => {
            const tab = view.tabs.find((x) => x.id === t.key);
            const active = toneOf(t.key) === 'active';
            // The empty pane too, selected in pane mode.
            if (!active && tab?.guest === undefined) return null;
            return (
              <div
                key={`ring-${t.key}`}
                aria-hidden="true"
                className={cn(
                  'pointer-events-none absolute z-10 ring-inset',
                  active ? 'ring-1 ring-secondary-foreground' : 'ring-2 ring-sky-500',
                )}
                style={px({ ...t.rect })}
                data-testid={active ? 'keys-ring' : 'share-ring'}
              />
            );
          })}
        {/* The state cards over the panes, and the empty pane. */}
        {shownTiles.map((t) => {
          if (t.key === '')
            return (
              <EmptyPane
                key="empty"
                style={px(bodyRect(t))}
                compact={compact}
                onDrag={(e, machine, item) => {
                  // A press within a menu's settle or the layout's (§5.2): a
                  // double click's second on a menu item over this list, or
                  // an entry a change just moved here. It would open the
                  // resource and give it the keys.
                  const listLive = !settling && menusSettled();
                  if (!listLive) return;
                  startGrab(
                    e,
                    { res: { machine, item } },
                    item.label,
                    () => void workspace.open(machine.machine_id, machine.alias, item).catch(() => undefined),
                  );
                }}
              />
            );
          const tab = view.tabs.find((x) => x.id === t.key);
          // Over the whole body, the slot's padding included: a terminal's
          // slot paints that padding black, which round a state card would
          // read as a heavy border (the dividers stay above, z-20).
          return tab === undefined ? null : (
            <PaneState key={`state-${t.key}`} tab={tab} place="absolute" area={px(bodyRect(t))} />
          );
        })}
        {/* The dividers: in the gaps; their hit area reaches over the slots'
            own padding, never a frame (layout/tile.ts). */}
        {laid.dividers.map((d) => {
          const row = d.dir === 'row';
          const pair = (d.weights[d.index] ?? 0) + (d.weights[d.index + 1] ?? 0);
          const live =
            slide !== null && slide.div.path.join('.') === d.path.join('.') && slide.div.index === d.index;
          const value = Math.round(((d.weights[d.index] ?? 0) / Math.max(1, pair)) * 100);
          return (
            <div
              key={`div-${d.path.join('.')}-${d.index}`}
              role="separator"
              aria-orientation={row ? 'vertical' : 'horizontal'}
              aria-valuenow={value}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Resize panes"
              tabIndex={0}
              className={cn(
                'group absolute z-20 touch-none outline-none',
                row ? 'cursor-col-resize' : 'cursor-row-resize',
              )}
              style={px(d.hit)}
              onPointerDown={(e) => pressDivider(e, d)}
              onKeyDown={(e) => keyDivider(e, d)}
              data-testid="divider"
              data-path={d.path.join('.')}
              data-index={d.index}
              {...captureMarks}
            >
              <span
                aria-hidden="true"
                className={cn(
                  'absolute rounded-full transition-colors group-hover:bg-input group-focus-visible:bg-brand motion-reduce:transition-none',
                  row
                    ? 'inset-y-1 left-1/2 w-0.5 -translate-x-1/2'
                    : 'inset-x-1 top-1/2 h-0.5 -translate-y-1/2',
                  live ? 'bg-brand' : 'bg-transparent',
                )}
              />
            </div>
          );
        })}
        {grab !== null && grab.target !== null && !('ws' in grab.target) && (
          <Landing grab={grab} target={grab.target} tiles={shownTiles} all={all} src={src} />
        )}
        {coverUp && (
          // The cover: from the first move to the end of any drag the pointer
          // is the dashboard's, over every frame (§5.2).
          <div
            className={cn(
              'fixed inset-0 z-50',
              slide !== null
                ? slide.div.dir === 'row'
                  ? 'cursor-col-resize'
                  : 'cursor-row-resize'
                : 'cursor-grabbing',
            )}
            data-testid="drag-cover"
          />
        )}
      </div>
      {grab !== null && (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed z-[60] flex items-center gap-1.5 rounded-md border border-border bg-surface px-2 py-1 text-xs font-medium shadow-md"
          style={{ left: grab.x + 14, top: grab.y + 14 }}
          data-testid="drag-ghost"
        >
          {grab.name}
        </div>
      )}
    </div>
  );
}

/** A tile filling the box (zoom, one pane, full screen). */
function soloTile(key: string, all: Rect): Tile {
  return {
    key,
    leaf: { kind: 'leaf', weight: 10000, pane: key === '' ? null : key },
    index: 0,
    rect: all,
    inner: { left: false, right: false, top: false, bottom: false },
  };
}

/** Where a dragged pane lands: its outline, and a word for it. */
function Landing({
  grab,
  target,
  tiles,
  all,
  src,
}: {
  grab: Grab;
  target: Exclude<Target, { ws: string }>;
  tiles: readonly Tile[];
  all: Rect;
  src: string | null;
}) {
  const from = src === null ? undefined : tiles.find((t) => t.key === src);
  let r: Rect | null = null;
  let word = '';
  if ('edge' in target) {
    r = edgeLanding(all, target.edge);
    word = EDGE_WORD[target.edge];
  } else {
    const t = tiles.find((x) => x.key === target.key);
    if (t !== undefined) {
      r = landing(t.rect, target.zone);
      word =
        target.zone === 'centre' && (t.key === '' || 'res' in grab.src) ? 'Here' : ZONE_WORD[target.zone];
    }
  }
  return (
    <>
      {from !== undefined && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute z-30 bg-background/50"
          style={px(from.rect)}
        />
      )}
      {r !== null && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute z-40 flex items-center justify-center rounded-md border-2 border-brand bg-brand/10"
          style={px(r)}
          data-testid="drop-outline"
          data-zone={'edge' in target ? `edge-${target.edge}` : target.zone}
        >
          <span className="rounded-full bg-surface px-2 py-0.5 text-xs font-medium shadow-sm">{word}</span>
        </div>
      )}
    </>
  );
}
