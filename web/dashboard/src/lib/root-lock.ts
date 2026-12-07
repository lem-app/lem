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

import { KEYBOARD_MIN } from './viewport';

/**
 * The dashboard's page never moves: every page is fixed to the viewport and
 * scrolls inside (AppShell, App), and the root is no scroller (index.html:
 * overflow hidden on html and body). Safari on iOS and iPadOS does not hold
 * to that by CSS alone. With its keyboard up it scrolls the page to show the
 * caret and lets the page be panned; after the keyboard went down the page
 * could stay offset and be dragged up and down, as if the root scrolled
 * (iPadOS 26). Two guards, for the dashboard's page only (main.tsx; the
 * admin pages scroll as a document):
 *
 * - A one-finger drag that nothing under it can scroll that way is no
 *   gesture: its touchmove is cancelled, so it cannot pan the page. What
 *   can scroll (the page's scroller, the sidebar's list, a dialog, the tab
 *   strip) scrolls as before, fields and sliders keep their touches, a
 *   frame's touches (the terminal's) never reach this page, and pinch zoom
 *   (two fingers, or a page zoomed in) pans as before.
 * - With no keyboard up, an offset the page was left at goes back to 0: on
 *   the window's scroll, and on the visual viewport's resize and scroll (the
 *   keyboard going down). While a keyboard is up Safari's own scroll stays
 *   (the workspace follows the visual viewport: lib/viewport.ts).
 */
export function lockRoot(win: Window = window): () => void {
  const doc = win.document;
  let last: { x: number; y: number } | null = null;

  const onStart = (e: TouchEvent) => {
    const t = e.touches.length === 1 ? e.touches.item(0) : null;
    last = t === null ? null : { x: t.clientX, y: t.clientY };
  };
  const onMove = (e: TouchEvent) => {
    const t = e.touches.length === 1 ? e.touches.item(0) : null;
    if (t === null || last === null) return;
    const dx = t.clientX - last.x;
    const dy = t.clientY - last.y;
    if (dx === 0 && dy === 0) return;
    last = { x: t.clientX, y: t.clientY };
    if (zoomed(win)) return;
    const vertical = Math.abs(dy) >= Math.abs(dx);
    if (scrolls(e.target, vertical, vertical ? dy : dx)) return;
    if (e.cancelable) e.preventDefault();
  };
  const onEnd = () => {
    last = null;
  };

  const settle = () => {
    if (zoomed(win) || keyboardUp(win)) return;
    const vv = win.visualViewport;
    if (win.scrollX !== 0 || win.scrollY !== 0 || (vv != null && Math.abs(vv.offsetTop) > 0.5)) {
      win.scrollTo(0, 0);
    }
  };

  doc.addEventListener('touchstart', onStart, { passive: true, capture: true });
  doc.addEventListener('touchmove', onMove, { passive: false, capture: true });
  doc.addEventListener('touchend', onEnd, { capture: true });
  doc.addEventListener('touchcancel', onEnd, { capture: true });
  win.addEventListener('scroll', settle);
  win.addEventListener('resize', settle);
  const vv = win.visualViewport;
  vv?.addEventListener('resize', settle);
  vv?.addEventListener('scroll', settle);
  settle();
  return () => {
    doc.removeEventListener('touchstart', onStart, { capture: true });
    doc.removeEventListener('touchmove', onMove, { capture: true });
    doc.removeEventListener('touchend', onEnd, { capture: true });
    doc.removeEventListener('touchcancel', onEnd, { capture: true });
    win.removeEventListener('scroll', settle);
    win.removeEventListener('resize', settle);
    vv?.removeEventListener('resize', settle);
    vv?.removeEventListener('scroll', settle);
  };
}

/** Pinch zoom: the visual viewport scaled, and a pan is how one looks around. */
function zoomed(win: Window): boolean {
  const vv = win.visualViewport;
  return vv != null && Math.abs(vv.scale - 1) > 0.01;
}

/** Safari's keyboard: the visual viewport at least KEYBOARD_MIN short of the
 * layout viewport (keyboardUpNow in lib/viewport.ts, without the focus). */
function keyboardUp(win: Window): boolean {
  const vv = win.visualViewport;
  if (vv == null) return false;
  return win.innerHeight - vv.height >= KEYBOARD_MIN;
}

const FIELDS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

/**
 * Whether a drag from target, the finger moving by delta along one axis,
 * has something to scroll: an element from target up that scrolls on that
 * axis and is not at its end that way (a finger moving down scrolls back up
 * to the top), or a field, which keeps its own touches (its text, a
 * slider's thumb).
 */
export function scrolls(target: EventTarget | null, vertical: boolean, delta: number): boolean {
  const doc = target instanceof Node ? target.ownerDocument : null;
  let el: Element | null =
    target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  for (; el !== null && el !== doc?.documentElement && el !== doc?.body; el = el.parentElement) {
    if (FIELDS.has(el.tagName) || (el instanceof HTMLElement && el.isContentEditable)) return true;
    const style = getComputedStyle(el);
    const overflow = vertical ? style.overflowY : style.overflowX;
    if (overflow !== 'auto' && overflow !== 'scroll' && overflow !== 'overlay') continue;
    const pos = Math.abs(vertical ? el.scrollTop : el.scrollLeft);
    const room = (vertical ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth) - pos;
    if (delta > 0 ? pos > 0.5 : room > 0.5) return true;
  }
  return false;
}
