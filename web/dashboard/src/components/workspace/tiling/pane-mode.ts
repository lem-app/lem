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

// A terminal can forge focus_out, so pane mode it enters is limited until the chord is pressed in
// the dashboard.
// The keys are handed over at the ending key's release, so a held Enter or letter cannot type into
// the pane.

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { closeMenus } from '@/components/ui/menu';
import { grantMark, SWALLOW_MAX_MS } from '@/runtime/focus-guard';
import { neighbour } from '@/runtime/layout/tile';
import {
  enterAllowed,
  FocusOutRate,
  focusOutTaken,
  isChord,
  paneKey,
  type Entry,
  type PaneKey,
} from '@/runtime/pane-mode';
import { accessEnded, type Tab, type Tiles, type Workspaces } from '@/runtime/workspace';
import type { PaneActions } from '../PaneHeader';
import { takeKeys } from './drag';

export type Origin = { pane: string } | { el: HTMLElement | null };

export interface PaneMode {
  entry: Entry;
  origin: Origin;
}

export interface PaneModeEnv {
  workspace: Workspaces;
  tiles: Tiles;
  slots: readonly Tab[];
  visible: boolean;
  full: boolean;
  box: RefObject<HTMLDivElement | null>;
  actionsOf: (key: string, tab: Tab | null) => PaneActions;
  giveKeys: (key: string) => void;
}

// Past the focus guard's last re-take (RETAKE_AT, 160 ms).
export const KEYS_CHECK_MS = 200;

const dialogOpen = (): boolean => document.querySelector('dialog[open], [aria-modal="true"]') !== null;

export function usePaneMode(env: PaneModeEnv): PaneMode | null {
  const [mode, setMode] = useState<PaneMode | null>(null);
  const cur = useRef<PaneMode | null>(null);
  const latest = useRef(env);
  latest.current = env;
  const rate = useRef(new FocusOutRate()).current;
  const leaving = useRef<{ code: string; then: () => void; timer: number } | null>(null);

  const set = (m: PaneMode | null) => {
    cur.current = m;
    setMode(m);
  };
  const dropLeaving = () => {
    const l = leaving.current;
    if (l !== null) window.clearTimeout(l.timer);
    leaving.current = null;
  };
  const cancel = () => {
    dropLeaving();
    if (cur.current !== null) set(null);
  };

  const selectedAt = useRef(-Infinity);
  const keysHome = (): boolean => {
    const home = latest.current.box.current?.closest('section') ?? null;
    return home !== null && document.activeElement === home && document.hasFocus();
  };

  const enter = (entry: Entry, origin: Origin) => {
    const e = latest.current;
    if (!e.visible || e.full) return;
    dropLeaving();
    closeMenus();
    // Pane mode only once the keys are home: a frame still holding them would get what is typed.
    takeKeys(e.box.current);
    if (!keysHome()) return;
    if ('pane' in origin) e.workspace.select(origin.pane);
    selectedAt.current = -Infinity;
    set({ entry, origin });
    // Chromium lands a frame's focus late, with no event.
    window.setTimeout(() => {
      if (cur.current !== null && !keysHome()) cancel();
    }, KEYS_CHECK_MS);
  };

  const leave = (code: string, to: Origin | { empty: true }) => {
    set(null);
    const then = () => {
      const e = latest.current;
      if (!e.visible || e.full) return;
      if ('empty' in to) {
        document
          .querySelector<HTMLElement>('[data-testid="empty-pane"] input')
          ?.focus({ preventScroll: true });
        return;
      }
      if ('pane' in to) {
        if (!e.workspace.shownPanes().includes(to.pane)) return;
        const tab = e.slots.find((t) => t.id === to.pane);
        if (tab?.idle === null && !accessEnded(tab)) e.giveKeys(to.pane);
        return;
      }
      const el = to.el;
      if (el !== null && el.isConnected && el.getClientRects().length > 0) el.focus({ preventScroll: true });
    };
    dropLeaving();
    leaving.current = {
      code,
      then,
      timer: window.setTimeout(() => {
        leaving.current = null;
      }, SWALLOW_MAX_MS),
    };
  };

  const act = (k: PaneKey, code: string) => {
    const m = cur.current;
    if (m === null) return;
    const e = latest.current;
    // The workspace's own, not the last render's: keys can come faster.
    const t = e.workspace.snapshot.tiles ?? e.tiles;
    const sel = t.selected;
    const tab = sel === '' ? null : (e.slots.find((x) => x.id === sel) ?? null);
    switch (k.kind) {
      case 'none':
        return;
      case 'select': {
        const next = neighbour(t.current.root, sel, k.side);
        if (next === null) return;
        if (t.zoom !== null) e.workspace.zoom(next === '' ? null : next);
        e.workspace.select(next);
        selectedAt.current = performance.now();
        return;
      }
      case 'unlock':
        set({ ...m, entry: 'd' });
        return;
      case 'move':
        if (tab !== null) e.actionsOf(sel, tab).nudge[k.side]?.();
        return;
      case 'zoom':
        if (tab !== null) e.actionsOf(sel, tab).zoom?.();
        return;
      case 'split':
        if (tab !== null) e.actionsOf(sel, tab).split(k.side);
        return;
      case 'close':
        e.actionsOf(sel, tab).close();
        return;
      case 'workspace': {
        const w = t.workspaces[k.index];
        if (w !== undefined) e.workspace.switchTo(w.id);
        return;
      }
      case 'enter': {
        const origin = 'pane' in m.origin ? m.origin.pane : null;
        const now = performance.now();
        if (!enterAllowed({ entry: m.entry, selected: sel, origin, selectedAt: selectedAt.current, now }))
          return;
        leave(code, sel === '' ? { empty: true } : { pane: sel });
        return;
      }
      case 'leave':
        leave(code, m.origin);
        return;
    }
  };

  useLayoutEffect(() => {
    const hosts = env.slots.flatMap((t) => (t.idle === null ? [t] : []));
    for (const t of hosts)
      t.host.onFocusOut = () => {
        // Every one received counts against the rate.
        if (!rate.take(t.id)) return;
        const e = latest.current;
        const shown = e.workspace.shownPanes().includes(t.id);
        const ok = focusOutTaken({
          id: t.id,
          frameKind: t.ref.kind,
          el: t.host.el,
          doc: document,
          granted: grantMark(t.id) !== null ? t.id : null,
          shown,
          open: e.visible && !e.full && cur.current === null && leaving.current === null,
        });
        if (ok) enter('frame', { pane: t.id });
      };
    return () => {
      for (const t of hosts) t.host.onFocusOut = null;
    };
  });

  // Cancelled before anything else of the page sees it; the focus guard's listener, registered
  // first, still runs first.
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const m = cur.current;
      const l = leaving.current;
      if (m === null && l === null) {
        if (ev.type !== 'keydown' || ev.repeat || !isChord(ev)) return;
        const e = latest.current;
        if (!e.visible || e.full || dialogOpen()) return;
        ev.preventDefault();
        ev.stopImmediatePropagation();
        const a = document.activeElement;
        enter('d', { el: a instanceof HTMLElement && a !== document.body ? a : null });
        return;
      }
      ev.preventDefault();
      ev.stopImmediatePropagation();
      const code = ev.code !== '' ? ev.code : ev.key;
      if (l !== null) {
        if (ev.type === 'keyup' && code === l.code) {
          dropLeaving();
          l.then();
        }
        return;
      }
      if (ev.type !== 'keydown' || m === null) return;
      const k = paneKey(ev, m.entry, latest.current.tiles.workspaces.length);
      // Only the user's own key unlocks the full set: a trusted event in D's
      // document, which no frame can make.
      act(k.kind === 'unlock' && !isChord(ev) ? { kind: 'leave' } : k, code);
    };
    const onPress = () => cancel();
    const onBlur = () => cancel();
    const onFocusIn = (ev: FocusEvent) => {
      if (cur.current === null) return;
      const home = latest.current.box.current?.closest('section') ?? null;
      if (ev.target !== home) cancel();
    };
    const keys = ['keydown', 'keypress', 'keyup'] as const;
    for (const k of keys) window.addEventListener(k, onKey, true);
    window.addEventListener('pointerdown', onPress, true);
    window.addEventListener('blur', onBlur);
    document.addEventListener('focusin', onFocusIn, true);
    return () => {
      for (const k of keys) window.removeEventListener(k, onKey, true);
      window.removeEventListener('pointerdown', onPress, true);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('focusin', onFocusIn, true);
      dropLeaving();
    };
    // The listeners read everything through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!env.visible || env.full) cancel();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [env.visible, env.full]);

  return mode;
}
