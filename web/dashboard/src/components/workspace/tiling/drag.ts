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
 * The pointer's part of a drag (ADR-0015 §5.2), shared by every handle: the
 * panes' headers and dividers, the empty pane's list, the workspace list.
 *
 *   - capture: pointer capture on the handle, the first of the cover's three
 *     parts. One place, so a test can plant its removal.
 *   - The workspace entry under a pane being dragged: the list marks it
 *     (a drop there moves the pane to that workspace). Entries are found by
 *     their rectangles ([data-ws-drop]), never by elementFromPoint: the cover
 *     is over them.
 */

import { useSyncExternalStore } from 'react';

/** Pointer capture on a drag's handle (§5.2, M-5). Marks the handle while
 * it holds the capture (data-captured), for the cover's tests. */
export function capture(el: Element, pointerId: number): void {
  try {
    el.setPointerCapture(pointerId);
  } catch {
    // No such pointer any more (released already): nothing to hold.
  }
}

/** Marks a handle while it holds the pointer: its gotpointercapture and
 * lostpointercapture. */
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

/**
 * Where a drag of any handle is: 'press' from the press (every slot takes no
 * pointer from then: a press on a handle may become a drag), 'move' from
 * its first move to its end (the cover is up too), null with none.
 */
export type DragPhase = 'press' | 'move' | null;

export function setDragPhase(p: DragPhase): void {
  if (p === phase) return;
  phase = p;
  for (const fn of listeners) fn();
}

export function useDragPhase(): DragPhase {
  return useSyncExternalStore(subscribe, () => phase);
}

/** The drag phase now (for tests). */
export function dragPhase(): DragPhase {
  return phase;
}

/** The workspace entry a pane would be dropped on now, or null. */
export function setDropWorkspace(id: string | null): void {
  if (id === dropWs) return;
  dropWs = id;
  for (const fn of listeners) fn();
}

export function useDropWorkspace(): string | null {
  return useSyncExternalStore(subscribe, () => dropWs);
}

/** A press on a handle, from its pointerdown to its end. */
export interface Gesture {
  move: (e: PointerEvent) => void;
  /** Released (`apply`), or given up: pointercancel, Escape, the window's
   * blur, the handle losing the pointer (unmounted, say), the page's stop. */
  end: (apply: boolean, e?: PointerEvent) => void;
  /** The document hold for the gesture (`hold('drag')`): on at its press,
   * off at its end, before `end`. */
  hold?: (on: boolean) => void;
}

/** Whether a press may start a gesture: the primary pointer's main button.
 * A second finger starts nothing (review of #305, S3-3). */
export function startsGesture(handlePress: { button: number; isPrimary: boolean }): boolean {
  return handlePress.button === 0 && handlePress.isPrimary;
}

/** The gesture under way, if any: one at a time. */
let live: (() => void) | null = null;

/** Begins the gesture of pointer `pointerId` at its press: the drag phase
 * 'press' (no slot takes the pointer) and its hold; and follows it on the
 * window until it ends (§5.2: release, pointercancel, Escape, the window
 * losing focus; and the handle losing the pointer, review of #305, S3-2),
 * when both are cleared before `end`. Only that pointer's events count. A
 * gesture already under way is given up first, before this one's phase and
 * hold, so its end clears nothing of this one's (V-S3-2). Returns a stop that
 * gives this one up (a component's unmount). */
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

/** Whether the keys go back, at a drag's end, to the frame that had them at
 * its start (reading 35): only if its pane is still shown, its access has not
 * ended, and no change of no act of the user's came meanwhile (the guard's
 * autoMark); else they stay on the Workspace (review of #305, S3-1). */
export function mayGiveBack(o: {
  had: string | null;
  shown: readonly string[];
  ended: boolean;
  markThen: number;
  markNow: number;
}): boolean {
  return o.had !== null && o.shown.includes(o.had) && !o.ended && o.markThen === o.markNow;
}

/** The keys to the Workspace (the section holding `el`) for a drag: Escape
 * then reaches the dashboard, never a frame. */
export function takeKeys(el: Element | null): void {
  const home = el?.closest('section');
  if (home instanceof HTMLElement && document.activeElement !== home) home.focus({ preventScroll: true });
}

/** How far a press moves before it is a drag (px). */
export const DRAG_START = 4;

/** How far a touch may move and still be a tap that gives (px). */
export const TAP_SLOP = 10;

/**
 * A press that gives a pane the keys (its cover, a phone's pane header): the
 * one rule for when. A mouse gives at its press. A touch or a pen gives at
 * the lift of the same primary pointer, inside the element it began on,
 * moved no further than TAP_SLOP, not cancelled (a scroll, a pinch) and not
 * lost: only the lift is a user activation (HTML), and iOS's Safari moves no
 * keys into a cross-origin frame without one. The element stays under the
 * finger for the whole touch, as it ends where it began.
 */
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

/** The workspace entry at (x, y) in the page, by the entries' rectangles. */
export function workspaceAt(x: number, y: number): string | null {
  for (const el of document.querySelectorAll<HTMLElement>('[data-ws-drop]')) {
    const r = el.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return el.getAttribute('data-ws-drop');
  }
  return null;
}
