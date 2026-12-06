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

export interface KeyboardViewport {
  /** The visible part of the page, from the layout viewport's top, in CSS pixels. */
  top: number;
  height: number;
}

/**
 * The part of the page a soft keyboard leaves visible, or null to use the
 * whole viewport (100dvh).
 *
 * Chrome on Android shrinks the layout viewport itself under the keyboard
 * (index.html's interactive-widget=resizes-content), so 100dvh is already
 * right there, and this is null. Safari on iOS ignores that setting: its
 * keyboard covers the page and only the visual viewport shrinks (and may
 * scroll), so the terminal's last rows, the prompt among them, would sit
 * under the keyboard. There the visual viewport is used. Pinch zoom (a scale
 * other than 1) also shrinks the visual viewport and is no keyboard: null.
 */
export function keyboardViewport(
  vv: Pick<VisualViewport, 'height' | 'offsetTop' | 'scale'> | null,
  innerHeight: number,
): KeyboardViewport | null {
  if (vv === null || Math.abs(vv.scale - 1) > 0.01) return null;
  if (vv.height >= innerHeight - 1) return null;
  return { top: Math.round(vv.offsetTop), height: Math.round(vv.height) };
}

function subscribe(fn: () => void): () => void {
  const vv = window.visualViewport;
  vv?.addEventListener('resize', fn);
  vv?.addEventListener('scroll', fn);
  window.addEventListener('resize', fn);
  return () => {
    vv?.removeEventListener('resize', fn);
    vv?.removeEventListener('scroll', fn);
    window.removeEventListener('resize', fn);
  };
}

let last: KeyboardViewport | null = null;
function snapshot(): KeyboardViewport | null {
  const now = keyboardViewport(window.visualViewport ?? null, window.innerHeight);
  // The same object while nothing changed, as useSyncExternalStore needs.
  if (now === null || last === null || now.top !== last.top || now.height !== last.height) last = now;
  return last;
}

export function useKeyboardViewport(): KeyboardViewport | null {
  return useSyncExternalStore(subscribe, snapshot);
}

/** Below Tailwind's md: one pane fits, the rail does not. */
export const NARROW_QUERY = '(max-width: 767.98px)';

function narrowQuery(): MediaQueryList | null {
  return typeof window.matchMedia === 'function' ? window.matchMedia(NARROW_QUERY) : null;
}

function subscribeNarrow(fn: () => void): () => void {
  const q = narrowQuery();
  q?.addEventListener('change', fn);
  return () => q?.removeEventListener('change', fn);
}

/** A narrow screen (a phone): the workspace shows one pane. */
export function useNarrow(): boolean {
  return useSyncExternalStore(subscribeNarrow, () => narrowQuery()?.matches === true);
}

/** A phone's width, or a phone's height (landscape, or Android's keyboard,
 * which shrinks the viewport itself). */
export const COMPACT_QUERY = '(max-width: 767.98px), (max-height: 499.98px)';

function compactQuery(): MediaQueryList | null {
  return typeof window.matchMedia === 'function' ? window.matchMedia(COMPACT_QUERY) : null;
}

function subscribeCompact(fn: () => void): () => void {
  const q = compactQuery();
  q?.addEventListener('change', fn);
  const off = subscribe(fn);
  return () => {
    q?.removeEventListener('change', fn);
    off();
  };
}

/** Whether there is little room over a pane (useCompact), as a boolean:
 * a keyboard's every move (the visual viewport scrolls) changes nothing. */
export function compactNow(): boolean {
  if (compactQuery()?.matches === true) return true;
  return keyboardViewport(window.visualViewport ?? null, window.innerHeight) !== null;
}

/** Little room over a pane: a phone, a short viewport, or an on-screen
 * keyboard up (iOS's, which leaves the viewport as it is). What sits over
 * a pane goes on one line then. */
export function useCompact(): boolean {
  return useSyncExternalStore(subscribeCompact, compactNow);
}
