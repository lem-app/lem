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
  /** Released (`apply`), or given up: pointercancel, Escape, the window's blur. */
  end: (apply: boolean, e?: PointerEvent) => void;
}

/** Follows a gesture on the window until it ends (§5.2: release,
 * pointercancel, Escape or the window losing focus). Returns a stop that
 * gives it up. */
export function track(g: Gesture): () => void {
  let over = false;
  const done = (apply: boolean, e?: PointerEvent) => {
    if (over) return;
    over = true;
    detach();
    g.end(apply, e);
  };
  const move = (e: PointerEvent) => g.move(e);
  const up = (e: PointerEvent) => done(true, e);
  const cancel = () => done(false);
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
    window.removeEventListener('keydown', key, true);
    window.removeEventListener('blur', blur, true);
  }
  window.addEventListener('pointermove', move, true);
  window.addEventListener('pointerup', up, true);
  window.addEventListener('pointercancel', cancel, true);
  window.addEventListener('keydown', key, true);
  window.addEventListener('blur', blur, true);
  return () => done(false);
}

/** The keys to the Workspace (the section holding `el`) for a drag: Escape
 * then reaches the dashboard, never a frame. */
export function takeKeys(el: Element | null): void {
  const home = el?.closest('section');
  if (home instanceof HTMLElement && document.activeElement !== home) home.focus({ preventScroll: true });
}

/** How far a press moves before it is a drag (px). */
export const DRAG_START = 4;

/** The workspace entry at (x, y) in the page, by the entries' rectangles. */
export function workspaceAt(x: number, y: number): string | null {
  for (const el of document.querySelectorAll<HTMLElement>('[data-ws-drop]')) {
    const r = el.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return el.getAttribute('data-ws-drop');
  }
  return null;
}
