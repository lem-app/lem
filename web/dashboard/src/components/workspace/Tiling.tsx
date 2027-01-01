// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Frame slots are never moved, re-parented or re-created by a layout action: only their rectangle
// changes.
// Every drag has all three parts of the cover (pointer capture, the cover from the first move, no
// slot taking
// the pointer from the press), then the settle.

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
import { flushSync } from 'react-dom';
import { cn } from '@lem/design-system/react/cn';
import { closeMenus, menusSettled } from '@lem/design-system/react/menu';
import { onFrame } from '@lem/design-system/react/press';
import type { InventoryItem, MachineSummary } from '@/api/types';
import { useLem } from '@/app-context';
import { canSplit, keyOf, parentOf, type LeafAt, type Side } from '@/runtime/layout/ops';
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
import {
  REFUSED,
  WorkspaceFull,
  drawnTab,
  frameAway,
  type Tab,
  type OpenTiles,
  type WorkspaceView,
} from '@/runtime/workspace';
import { useCardPane } from './conn';
import { FrameSlot, PaneState, giveTab, type BesideAction } from './Panes';
import { useViewKey } from './tiling/view-key';
import { EmptyPane, PaneChips, PaneHeader, type PaneActions, type PaneTone } from './PaneHeader';
import {
  DRAG_START,
  capture,
  captureMarks,
  focusPicker,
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
import { edgeToEdge, useViewPrefs } from './tiling/view-prefs';
import { paneName, paneStatus } from './keys';
import { workspaceLabel } from './WorkspaceList';

export const SETTLE_MS = 300;
export const REST_MS = 250;
export const KEY_COMMIT_MS = 300;

const NO_ROOM = 'There is no room for another pane here.';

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
    const read = () => {
      // Rounded down: a pane half a pixel taller than its box ends past the edge of the screen.
      const { width, height } = e.getBoundingClientRect();
      const [w, h] = [Math.floor(width), Math.floor(height)];
      setSize((s) => (s.w === w && s.h === h ? s : { w, h }));
    };
    read();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(read);
    ro.observe(e);
    return () => ro.disconnect();
  }, [el]);
  return size;
}

function usePresses(): { down: RefObject<boolean>; ended: RefObject<number> } {
  const down = useRef(false);
  const ended = useRef(0);
  useEffect(() => {
    const on = (e: Event) => {
      if (!onFrame(e)) down.current = true;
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

type Target = { edge: Side } | { key: string; zone: Zone } | { ws: string };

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
  tiles: OpenTiles;
  slots: readonly Tab[];
  visible: boolean;
  narrow: boolean;
  keys: string | null;
  granted: string | null;
  tried: string | null;
  onGive: () => void;
  onFull: (tab: Tab) => void;
  beside: (tab: Tab) => BesideAction;
  said: (s: string) => void;
  typing?: boolean;
}) {
  const { workspace } = useLem();
  const [prefs, setPrefs] = useViewPrefs();
  const coarse = useMedia('(pointer: coarse)');
  const full = view.full === null ? null : (slots.find((t) => t.id === view.full) ?? null);
  const focusStyle = prefs.focus && !narrow;
  // A phone's one pane is drawn to the edges in either style.
  const compact = !narrow && edgeToEdge(prefs);
  const edge = narrow || compact || full !== null;
  const gap = narrow ? 0 : compact ? 1 : 8;
  const hit = coarse ? 24 : 8;
  const headDefault = narrow ? 44 : compact ? 24 : 32;
  const box = useRef<HTMLDivElement>(null);
  const size = useSize(box);
  const dragNow = useDragPhase();
  const presses = usePresses();

  const [slide, setSlide] = useState<{ div: Divider; weights: number[] } | null>(null);
  const [held, setHeld] = useState<ReadonlyMap<string, { w: number; h: number }> | null>(null);
  const [grab, setGrab] = useState<Grab | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [heads, setHeads] = useState<ReadonlyMap<string, number>>(new Map());

  const all: Rect = { x: 0, y: 0, w: size.w, h: size.h };
  const model = tiles.current.root;
  const root = slide === null ? model : withWeights(model, slide.div.path, slide.weights);
  const cramped = !narrow && size.w > 0 && !fits(model, all, gap);
  useEffect(() => workspace.setCramped(cramped), [cramped, workspace]);
  const one = narrow || cramped;
  const keysHere = leaves(model).map(keyOf);
  const multi = keysHere.length > 1;
  const laid =
    full !== null
      ? { tiles: [soloTile(full.id, all)], dividers: [] as Divider[] }
      : tiles.zoom !== null
        ? { tiles: [soloTile(tiles.zoom, all)], dividers: [] as Divider[] }
        : one
          ? { tiles: [soloTile(tiles.selected, all)], dividers: [] as Divider[] }
          : tile(root, all, gap, hit, FIT);
  const shownTiles = visible ? laid.tiles : [];
  const drawn = slots.map((t) => drawnTab(t, tiles));
  const cardPane = useCardPane(
    drawn.filter((x) => shownTiles.some((t) => t.key === x.id)),
    tiles.selected,
  );
  const paneMode = usePaneMode({
    workspace,
    tiles,
    slots,
    drawn,
    visible,
    full: full !== null,
    box,
    actionsOf: (key, tab) => actionsOf(key, tab),
    giveKeys: (key) => giveKeys(key),
  });
  const chosen = paneMode === null ? null : tiles.selected;
  const status = (() => {
    if (paneMode === null) return null;
    const t = chosen === '' ? null : (drawn.find((x) => x.id === chosen) ?? undefined);
    return {
      text: paneStatus(t, t != null && t.idle === null && !frameAway(t)),
      name: paneName(t),
      guest: t != null && t.guest !== undefined,
      level: paneMode.entry === 'd' ? ('full' as const) : ('limited' as const),
    };
  })();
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
  const padding = one || full !== null || compact ? 0 : pad(gap, hit);
  const headOf = (key: string): number => (full !== null ? 0 : (heads.get(key) ?? headDefault));
  const bodyRect = (t: Tile): Rect => bodyOf(t.rect, headOf(t.key));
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

  const sig = shownTiles
    .filter((t) => t.key !== '')
    .map((t) => {
      const f = frameRect(t);
      return `${t.key}:${f.x},${f.y},${f.w},${f.h}`;
    })
    .join('|');
  // In full screen there is no header: the one that comes back after it is under the pointer anew.
  const rowHeight = full !== null ? 0 : headDefault;
  // Heights left out: the on-screen keyboard changes them without moving a header, and must not
  // close an open menu.
  const headsAt = shownTiles
    .filter((t) => t.key !== '')
    .map((t) => `${t.key}:${t.rect.x},${t.rect.y},${t.rect.w},${rowHeight}`)
    .join('|');
  const panesAt = shownTiles
    .filter((t) => t.key !== '')
    .map((t) => `${t.key}:${t.rect.x},${t.rect.y},${t.rect.w},${t.rect.h},${rowHeight}`)
    .join('|');
  const [settling, setSettling] = useState(false);
  const [panesMoved, setPanesMoved] = useState(false);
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
  const panesBefore = useRef(panesAt);
  useLayoutEffect(() => {
    if (panesBefore.current === panesAt) return;
    panesBefore.current = panesAt;
    setPanesMoved(true);
  }, [panesAt]);
  useEffect(() => {
    if (!settling) return;
    let timer = 0;
    const check = () => {
      const quiet = performance.now() - Math.max(changed.current, presses.ended.current);
      if (!presses.down.current && quiet >= SETTLE_MS) {
        setSettling(false);
        setPanesMoved(false);
      } else timer = window.setTimeout(check, presses.down.current ? 50 : SETTLE_MS - quiet);
    };
    timer = window.setTimeout(check, SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [settling, sig, presses]);

  useEffect(() => {
    if (dragNow !== null) closeMenus();
  }, [dragNow]);
  const menusAt = `${tiles.current.id} ${headsAt}`;
  const menusBefore = useRef(menusAt);
  useEffect(() => {
    if (menusBefore.current === menusAt) return;
    menusBefore.current = menusAt;
    closeMenus();
  }, [menusAt]);

  const coverUp = dragNow === 'move';
  const slotsOff = dragNow !== null || settling;
  // Headers too through the settle: a press on one gives its pane the keys, and one a change moved
  // under the pointer is not meant. A line come or gone under a header's row moves only the frame:
  // the row's own controls are where they were.
  const headOff = settling && panesMoved;

  const gesture = useRef<(() => void) | null>(null);
  useEffect(() => () => gesture.current?.(), []);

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

  // The keys come to the Workspace, so Escape (which ends a drag) never reaches a frame.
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
      ended: frameAway(tab),
      markThen: had.mark,
      markNow: workspace.autoMark,
    });
    if (!back) return;
    giveTab(tab, onGive);
  };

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
    // One engine resize per commit, not one per key press.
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
    const at: LeafAt | undefined =
      'edge' in t
        ? { edge: t.edge }
        : 'key' in t && t.zone !== 'centre'
          ? { beside: t.key, side: t.zone }
          : undefined;
    workspace.openHere(machine.machine_id, machine.alias, item, at).catch((e: unknown) => {
      if (e instanceof WorkspaceFull || (e instanceof DOMException && e.name === 'AbortError')) return;
      throw e;
    });
  };

  const giveKeys = (key: string) => {
    workspace.select(key);
    const tab = drawn.find((t) => t.id === key);
    if (tab?.idle === null) giveTab(tab, onGive);
  };
  useViewKey({
    visible,
    tab: drawn.find((t) => t.id === (view.full ?? tiles.selected)) ?? null,
    giveKeys,
  });

  const others = tiles.workspaces.filter((w) => w.id !== tiles.current.id);
  const refusal = canSplit(tiles.current);
  const splitOk = refusal === null;
  const addPane = (key: string, side: Side) => {
    // The picker is there to take the keys once the pane is drawn.
    flushSync(() => {
      if (!keysHere.includes('')) workspace.splitPane(key, side);
      else {
        if (tiles.zoom !== null) workspace.zoom(null);
        workspace.select('');
      }
    });
    focusPicker();
  };
  const addRefusal = (canFit: boolean): string | null =>
    keysHere.includes('') ? null : refusal !== null ? REFUSED[refusal] : canFit ? null : NO_ROOM;
  const actionsOf = (key: string, tab: Tab | null): PaneActions => {
    const away = tab?.liveIn !== undefined;
    const sides: Side[] = ['left', 'right', 'top', 'bottom'];
    const nudge: Partial<Record<Side, () => void>> = {};
    if (tab !== null && !narrow && tiles.zoom === null)
      for (const s of sides) if (workspace.canNudge(key, s)) nudge[s] = () => void workspace.nudge(key, s);
    // Zoomed, a pane is split at the size it goes back to.
    const at = (tiles.zoom === null ? shownTiles : tile(model, all, gap, hit, FIT).tiles).find(
      (t) => t.key === key,
    )?.rect;
    const longSide: Side = at !== undefined && at.h > at.w ? 'bottom' : 'right';
    const canSplitTo = (side: Side) =>
      splitOk && (one || fits(placed(model, null, { beside: key, side }), all, gap));
    return {
      canSplit: canSplitTo,
      split: (side) => {
        if (tab !== null && canSplitTo(side)) workspace.splitPane(tab.id, side);
      },
      zoomed: tiles.zoom === key,
      zoom:
        tab === null || (!multi && tiles.zoom === null)
          ? null
          : () => workspace.zoom(tiles.zoom === key ? null : key),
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
      full: tab === null || away || narrow ? null : () => onFull(tab),
      beside: tab === null || away || tab.guest !== undefined ? null : beside(tab),
      longSide,
      add:
        tab === null
          ? null
          : { run: () => addPane(key, longSide), refusal: addRefusal(canSplitTo(longSide)) },
    };
  };
  const topRight = focusStyle
    ? shownTiles.reduce<Tile | null>(
        (best, t) =>
          best === null || t.rect.y < best.rect.y || (t.rect.y === best.rect.y && t.rect.x > best.rect.x)
            ? t
            : best,
        null,
      )
    : null;

  // By place, not by element: a pane's header, frame and cards are siblings here. A touch has no hover.
  const trackOver = (e: ReactPointerEvent<HTMLDivElement>) => {
    const b = box.current?.getBoundingClientRect();
    if (b === undefined || e.pointerType === 'touch') return;
    const [x, y] = [e.clientX - b.left, e.clientY - b.top];
    const t = shownTiles.find(({ rect: r }) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h);
    setOver(t?.key ?? null);
  };

  const src = grab === null ? null : 'pane' in grab.src ? grab.src.pane : null;
  return (
    <div
      className={cn(
        'flex min-h-0 min-w-0 flex-1 flex-col',
        // A frame that reaches below its pane covers nothing the page has there.
        '[&:not(:last-child)]:overflow-clip',
        full !== null && 'p-0',
      )}
    >
      {!narrow && cramped && full === null && tiles.zoom === null && !typing && (
        <PaneChips tiles={tiles} compact={compact} settling={settling} />
      )}
      <div
        ref={box}
        className={cn('relative min-h-0 flex-1', compact && full === null && 'bg-border')}
        data-testid="panes"
        data-style={focusStyle ? 'focus' : prefs.style}
        data-dragging={dragNow ?? undefined}
        data-settling={settling ? 'true' : undefined}
        data-cramped={cramped ? 'true' : undefined}
        data-pane-mode={paneMode?.entry}
        // A frame takes the pointer's moves: entering it is the last this page hears.
        onPointerOver={trackOver}
        onPointerMove={trackOver}
        onPointerLeave={() => setOver(null)}
      >
        {full === null &&
          shownTiles.map((t) => {
            const tab = t.key === '' ? null : (drawn.find((x) => x.id === t.key) ?? null);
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
                on={shownTiles.length === 1 || t.key === tiles.selected}
                over={t.key === over && dragNow !== 'move'}
                paneStatus={t.key === chosen ? status : null}
                tried={tab !== null && tab.id === tried}
                shown={visible}
                width={t.rect.w}
                frameWidth={frameRect(t).w - (edge ? 0 : 2)}
                inert={headOff}
                lineInert={settling}
                exitFocus={
                  topRight !== null && topRight.key === t.key ? () => setPrefs({ focus: false }) : null
                }
                onHeight={(h) => setHeads((m) => (m.get(t.key) === h ? m : new Map(m).set(t.key, h)))}
                onEnter={() => giveKeys(t.key)}
                onPress={(e, menu) => {
                  // A press that closes a menu, or a double click's second
                  // landing where one was: not a press on this header.
                  if (!menusSettled()) return;
                  const click = menu ?? (() => giveKeys(t.key));
                  if (narrow || tab === null) {
                    tapGive(e, click, menu !== null);
                    return;
                  }
                  startGrab(e, { pane: t.key }, tab.label, click);
                }}
              />
            );
          })}
        {slots.map((tab, i) => {
          const t = drawn[i]?.liveIn === undefined ? tileOf.get(tab.id) : undefined;
          if (t === undefined)
            return (
              <FrameSlot
                key={tab.id}
                tab={tab}
                place="hidden"
                keys={tab.id === keys}
                covered={tab.id !== granted}
                onGive={onGive}
              />
            );
          const b = bodyRect(t);
          const f = frameRect(t);
          const layout = tab.host?.agent()?.layout;
          const live = layout === 'agent' || layout === 'both';
          const h = live ? null : (held?.get(tab.id) ?? null);
          return (
            <FrameSlot
              key={tab.id}
              tab={tab}
              place=""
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
                edge,
                last: t.rect.y + t.rect.h >= size.h,
                share: tab.guest !== undefined,
                active: toneOf(tab.id) === 'active',
                off: slotsOff,
                held: h,
              }}
            />
          );
        })}
        {narrow &&
          full === null &&
          shownTiles.map((t) => {
            const tab = view.tabs.find((x) => x.id === t.key);
            if (tab?.guest === undefined) return null;
            return (
              <div
                key={`ring-${t.key}`}
                aria-hidden="true"
                className="pointer-events-none absolute z-10 ring-2 ring-sky-500 ring-inset"
                style={px({ ...t.rect })}
                data-testid="share-ring"
              />
            );
          })}
        {shownTiles.map((t) => {
          if (t.key === '')
            return (
              <EmptyPane
                key="empty"
                style={px(bodyRect(t))}
                compact={edge}
                onDrag={(e, machine, item) => {
                  // A press within a menu's or the layout's settle would open the resource and give
                  // it the keys.
                  const listLive = !settling && menusSettled();
                  if (!listLive) return;
                  startGrab(
                    e,
                    { res: { machine, item } },
                    item.label,
                    () =>
                      void workspace.openHere(machine.machine_id, machine.alias, item).catch(() => undefined),
                  );
                }}
              />
            );
          const tab = drawn.find((x) => x.id === t.key);
          return tab === undefined ? null : (
            <PaneState
              key={`state-${t.key}`}
              tab={tab}
              place="absolute"
              area={px(bodyRect(t))}
              card={t.key === cardPane}
            />
          );
        })}
        {/* The dividers: in the gaps. Their hit area reaches over the slots' own padding
            (layout/tile.ts); Compact has none, so there it lies over the frames' edges. */}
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
                  'absolute transition-colors group-hover:bg-input group-focus-visible:bg-brand motion-reduce:transition-none',
                  row ? 'left-1/2 -translate-x-1/2' : 'top-1/2 -translate-y-1/2',
                  compact
                    ? row
                      ? 'inset-y-0 w-px'
                      : 'inset-x-0 h-px'
                    : row
                      ? 'inset-y-1 w-0.5 rounded-full'
                      : 'inset-x-1 h-0.5 rounded-full',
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

function soloTile(key: string, all: Rect): Tile {
  return {
    key,
    leaf: { kind: 'leaf', weight: 10000, pane: key === '' ? null : key },
    index: 0,
    rect: all,
    inner: { left: false, right: false, top: false, bottom: false },
  };
}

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
