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

import { useSyncExternalStore } from 'react';

export function capture(el: Element, pointerId: number): void {
  try {
    el.setPointerCapture(pointerId);
  } catch {
    // No such pointer any more (released already): nothing to hold.
  }
}

export const captureMarks = {
  onGotPointerCapture: (e: { currentTarget: Element }) =>
    e.currentTarget.setAttribute('data-captured', 'true'),
  onLostPointerCapture: (e: { currentTarget: Element }) => e.currentTarget.removeAttribute('data-captured'),
};

let dropWs: string | null = null;
let phase: DragPhase = null;
const listeners = new Set<() => void>();
const subscribe = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

export type DragPhase = 'press' | 'move' | null;

export function setDragPhase(p: DragPhase): void {
  if (p === phase) return;
  phase = p;
  for (const fn of listeners) fn();
}

export function useDragPhase(): DragPhase {
  return useSyncExternalStore(subscribe, () => phase);
}

export function dragPhase(): DragPhase {
  return phase;
}

export function setDropWorkspace(id: string | null): void {
  if (id === dropWs) return;
  dropWs = id;
  for (const fn of listeners) fn();
}

export function useDropWorkspace(): string | null {
  return useSyncExternalStore(subscribe, () => dropWs);
}

export interface Gesture {
  move: (e: PointerEvent) => void;
  end: (apply: boolean, e?: PointerEvent) => void;
  hold?: (on: boolean) => void;
}

export function startsGesture(handlePress: { button: number; isPrimary: boolean }): boolean {
  return handlePress.button === 0 && handlePress.isPrimary;
}

let live: (() => void) | null = null;

// A gesture already under way is given up first, before this one's phase and hold, so its end
// clears nothing of this one's.
export function track(pointerId: number, g: Gesture): () => void {
  live?.();
  setDragPhase('press');
  g.hold?.(true);
  let over = false;
  const done = (apply: boolean, e?: PointerEvent) => {
    if (over) return;
    over = true;
    if (live === stop) live = null;
    detach();
    setDragPhase(null);
    g.hold?.(false);
    g.end(apply, e);
  };
  const mine = (e: PointerEvent) => e.pointerId === pointerId;
  const move = (e: PointerEvent) => {
    if (mine(e)) g.move(e);
  };
  const up = (e: PointerEvent) => {
    if (mine(e)) done(true, e);
  };
  const cancel = (e: PointerEvent) => {
    if (mine(e)) done(false);
  };
  const key = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    done(false);
  };
  const blur = (e: Event) => {
    if (e.target === window) done(false);
  };
  function detach() {
    window.removeEventListener('pointermove', move, true);
    window.removeEventListener('pointerup', up, true);
    window.removeEventListener('pointercancel', cancel, true);
    window.removeEventListener('lostpointercapture', cancel, true);
    window.removeEventListener('keydown', key, true);
    window.removeEventListener('blur', blur, true);
  }
  window.addEventListener('pointermove', move, true);
  window.addEventListener('pointerup', up, true);
  window.addEventListener('pointercancel', cancel, true);
  // After a release the capture goes too, but the release has ended the
  // gesture by then: a loss before it is a handle gone (or taken).
  window.addEventListener('lostpointercapture', cancel, true);
  window.addEventListener('keydown', key, true);
  window.addEventListener('blur', blur, true);
  const stop = () => done(false);
  live = stop;
  return stop;
}

// Only if its pane is still shown, its access has not ended, and no change came meanwhile without
// the user's act.
export function mayGiveBack(o: {
  had: string | null;
  shown: readonly string[];
  ended: boolean;
  markThen: number;
  markNow: number;
}): boolean {
  return o.had !== null && o.shown.includes(o.had) && !o.ended && o.markThen === o.markNow;
}

// Escape then reaches the dashboard, never a frame.
export function takeKeys(el: Element | null): void {
  const home = el?.closest('section');
  if (home instanceof HTMLElement && document.activeElement !== home) home.focus({ preventScroll: true });
}

export const DRAG_START = 4;

export const TAP_SLOP = 10;

// A touch or pen gives at the lift: only the lift is a user activation, and iOS Safari moves no
// keys
// into a cross-origin frame without one.
export interface TapPress {
  pointerType: string;
  pointerId: number;
  isPrimary: boolean;
  clientX: number;
  clientY: number;
  currentTarget: Element;
}
export function tapGive(e: TapPress, give: () => void): void {
  if (e.pointerType !== 'touch' && e.pointerType !== 'pen') {
    give();
    return;
  }
  if (!e.isPrimary) return;
  const el = e.currentTarget;
  const { pointerId: id, clientX: x0, clientY: y0 } = e;
  const types = ['pointerup', 'pointercancel', 'lostpointercapture'] as const;
  const end = (u: PointerEvent) => {
    if (u.pointerId !== id) return;
    for (const t of types) window.removeEventListener(t, end, true);
    if (u.type !== 'pointerup' || !el.isConnected) return;
    const r = el.getBoundingClientRect();
    const inside = u.clientX >= r.left && u.clientX <= r.right && u.clientY >= r.top && u.clientY <= r.bottom;
    if (inside && Math.hypot(u.clientX - x0, u.clientY - y0) <= TAP_SLOP) give();
  };
  for (const t of types) window.addEventListener(t, end, true);
}

// By rectangles, never elementFromPoint: the cover is over the entries.
export function workspaceAt(x: number, y: number): string | null {
  for (const el of document.querySelectorAll<HTMLElement>('[data-ws-drop]')) {
    const r = el.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return el.getAttribute('data-ws-drop');
  }
  return null;
}
