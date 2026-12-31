// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useSyncExternalStore } from 'react';

export interface KeyboardViewport {
  top: number;
  height: number;
}

// Safari on iOS ignores interactive-widget=resizes-content: its keyboard covers the page and only
// the visual viewport shrinks, so that is used. Chrome on Android shrinks the layout viewport:
// null.
// Pinch zoom (scale other than 1) also shrinks the visual viewport and is no keyboard.
export function keyboardViewport(
  vv: Pick<VisualViewport, 'height' | 'offsetTop' | 'scale'> | null,
  innerHeight: number,
): KeyboardViewport | null {
  if (vv === null || Math.abs(vv.scale - 1) > 0.01) return null;
  if (vv.height >= innerHeight - 1) return null;
  return { top: Math.round(vv.offsetTop), height: Math.round(vv.height) };
}

export function onKeyboardViewportChange(fn: () => void): () => void {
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

// The layout viewport's height as the page is laid out, read from a fixed box as tall as it, as the
// shell is. Safari on an iPhone can read innerHeight as short as the visual viewport for a moment
// with its keyboard up and a frame's field in the focus, though nothing is laid out shorter, and
// tell no one when it reads the page's height again: by innerHeight the page was laid out without
// the keyboard and stayed so. jsdom lays out nothing: innerHeight there.
let probe: HTMLElement | null = null;
function layoutHeight(): number {
  if (probe === null || !probe.isConnected) {
    probe = document.createElement('div');
    probe.setAttribute('aria-hidden', 'true');
    probe.style.cssText =
      'position:fixed;top:0;bottom:0;left:0;width:0;visibility:hidden;pointer-events:none';
    document.body.append(probe);
  }
  return probe.offsetHeight || window.innerHeight;
}

let last: KeyboardViewport | null = null;
export function keyboardViewportNow(): KeyboardViewport | null {
  const now = keyboardViewport(window.visualViewport ?? null, layoutHeight());
  // The same object while nothing changed, as useSyncExternalStore needs.
  if (now === null || last === null || now.top !== last.top || now.height !== last.height) last = now;
  return last;
}

export function useKeyboardViewport(): KeyboardViewport | null {
  return useSyncExternalStore(onKeyboardViewportChange, keyboardViewportNow);
}

// Just below Tailwind's md breakpoint.
export const NARROW_QUERY = '(max-width: 767.98px)';

function narrowQuery(): MediaQueryList | null {
  return typeof window.matchMedia === 'function' ? window.matchMedia(NARROW_QUERY) : null;
}

function subscribeNarrow(fn: () => void): () => void {
  const q = narrowQuery();
  q?.addEventListener('change', fn);
  return () => q?.removeEventListener('change', fn);
}

export function useNarrow(): boolean {
  return useSyncExternalStore(subscribeNarrow, () => narrowQuery()?.matches === true);
}

export const COARSE_QUERY = '(pointer: coarse)';

export function coarseNow(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(COARSE_QUERY).matches;
}

export function onCoarseChange(fn: () => void): () => void {
  const q = typeof matchMedia === 'function' ? matchMedia(COARSE_QUERY) : null;
  q?.addEventListener('change', fn);
  return () => q?.removeEventListener('change', fn);
}
