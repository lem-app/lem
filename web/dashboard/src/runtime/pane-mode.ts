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
 * Pane mode (ADR-0015 §6.4, §6.7): the panes controlled from the keyboard.
 * The pure half: which key does what, and when a terminal's `focus_out` is
 * taken. The view (components/workspace/tiling/pane-mode.ts) does the rest.
 *
 * Entered by the chord, Ctrl+Shift+Space: in a terminal frame (term.js takes
 * it before its view-mode branch and posts `focus_out`), or in the
 * dashboard's own document. While pane mode is on the keys are the
 * dashboard's, so no key typed then reaches any frame: the dashboard cannot
 * send keys into a frame, and never tries. Leaving it gives the keys back by
 * the dashboard's own give (FrameHost.focus), so the focus guard's rules and
 * the terminal's gate apply as to any give.
 */

import type { Side } from './layout/ops';

/**
 * How pane mode was entered, and so which keys it binds (§6.4 as amended
 * 2026-12-12, review of #335, S2-1):
 *
 *   - 'frame', limited: by a terminal's focus_out. A compromised terminal
 *     can forge it at a moment it picks (it sees what is typed), so the
 *     user's next keys must not become commands: arrows select, Escape
 *     leaves, Enter gives the keys to the origin pane or to a pane selected
 *     at least ENTER_DWELL_MS ago (a quicker Enter does nothing), the chord
 *     unlocks the full set, and every other key leaves and is dropped.
 *   - 'd', full: by the chord in the dashboard's own document, a trusted key
 *     event no frame can forge (or the chord again in limited pane mode).
 */
export type Entry = 'frame' | 'd';

/** Limited pane mode: Enter gives the keys to a pane other than the origin
 * only once it has been selected this long (ms). Up, then Enter typed as a
 * shell's history after a forged focus_out does not move the keys. */
export const ENTER_DWELL_MS = 500;

/** What a key does in pane mode. */
export type PaneKey =
  /** Select the neighbouring pane on that side. */
  | { kind: 'select'; side: Side }
  /** Move the selected pane that way (swap, or span the edge). */
  | { kind: 'move'; side: Side }
  | { kind: 'zoom' }
  /** Split the selected pane: an empty pane on that side. */
  | { kind: 'split'; side: 'right' | 'bottom' }
  | { kind: 'close' }
  /** Go to the workspace at that position (0-based). */
  | { kind: 'workspace'; index: number }
  /** Give the selected pane the keys. */
  | { kind: 'enter' }
  /** Limited pane mode: the chord again, the full set from now on (the
   * view checks the event is trusted). */
  | { kind: 'unlock' }
  /** Escape, and every key with no binding: the keys back to where pane mode
   * was entered from; the key itself is dropped. */
  | { kind: 'leave' }
  /** A modifier alone, or a key's repeat: dropped, pane mode stays. */
  | { kind: 'none' };

/** The key event's fields pane mode reads. */
export interface KeyLike {
  key: string;
  code: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  repeat: boolean;
  isComposing?: boolean;
}

const MODIFIERS = new Set([
  'Shift',
  'Control',
  'Alt',
  'AltGraph',
  'Meta',
  'OS',
  'Fn',
  'FnLock',
  'Hyper',
  'Super',
  'CapsLock',
  'NumLock',
  'ScrollLock',
]);

const ARROWS: Record<string, Side> = {
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'top',
  ArrowDown: 'bottom',
};

/** `h j k l`, as vi's (only when entered in the dashboard: Entry). */
const VI: Record<string, Side> = { h: 'left', j: 'bottom', k: 'top', l: 'right' };

/**
 * The chord, in the dashboard's own document: Ctrl+Shift+Space, a trusted
 * keydown, no Alt or Cmd (term.js paneChord, the same rule).
 */
export function isChord(e: KeyLike & { type: string; isTrusted: boolean }): boolean {
  if (e.type !== 'keydown' || !e.isTrusted || e.isComposing === true) return false;
  if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return false;
  return e.code === 'Space' || e.key === ' ';
}

/**
 * What `e`, a keydown in pane mode, does. `workspaces`: how many there are
 * (a digit past them has no binding).
 */
export function paneKey(e: KeyLike, entry: Entry, workspaces: number): PaneKey {
  if (MODIFIERS.has(e.key)) return { kind: 'none' };
  // A key held from before, or held past its first press: never a command,
  // and never a way out (its repeats are no new key of the user's).
  if (e.repeat) return { kind: 'none' };
  if (e.isComposing === true) return { kind: 'leave' };
  const other = e.ctrlKey || e.altKey || e.metaKey;
  const arrow = ARROWS[e.key];
  const plain = !other && !e.shiftKey;
  if (entry === 'frame') {
    // Limited (forged entry possible): select, Enter, Escape, the chord.
    if (arrow !== undefined && plain) return { kind: 'select', side: arrow };
    if (e.key === 'Enter' && plain) return { kind: 'enter' };
    if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && (e.code === 'Space' || e.key === ' '))
      return { kind: 'unlock' };
    return { kind: 'leave' };
  }
  if (arrow !== undefined && !other)
    return e.shiftKey ? { kind: 'move', side: arrow } : { kind: 'select', side: arrow };
  if (other) return { kind: 'leave' };
  if (!e.shiftKey) {
    const vi = VI[e.key];
    if (vi !== undefined) return { kind: 'select', side: vi };
  }
  if (e.key === 'Enter') return e.shiftKey ? { kind: 'leave' } : { kind: 'enter' };
  if (e.key === 'z' && !e.shiftKey) return { kind: 'zoom' };
  if (e.key === 'x' && !e.shiftKey) return { kind: 'close' };
  // tmux's: % beside, " below (each typed with Shift on most layouts).
  if (e.key === '%') return { kind: 'split', side: 'right' };
  if (e.key === '"') return { kind: 'split', side: 'bottom' };
  if (/^[1-9]$/.test(e.key)) {
    const index = Number(e.key) - 1;
    return index < workspaces ? { kind: 'workspace', index } : { kind: 'leave' };
  }
  return { kind: 'leave' };
}

/**
 * Whether Enter gives the keys now (§6.4 as amended): always in the full
 * set; in limited pane mode to the pane it was entered from, or to one
 * selected at least ENTER_DWELL_MS ago. Else Enter does nothing and pane
 * mode stays.
 */
export function enterAllowed(c: {
  entry: Entry;
  selected: string;
  /** The pane pane mode was entered from, if a pane. */
  origin: string | null;
  /** When the selection last changed in pane mode. */
  selectedAt: number;
  now: number;
}): boolean {
  if (c.entry === 'd' || c.selected === c.origin) return true;
  return c.now - c.selectedAt >= ENTER_DWELL_MS;
}

/** At most this many focus_out a second from one frame (§6.7). */
export const FOCUS_OUT_MAX = 4;
export const FOCUS_OUT_WINDOW_MS = 1000;

/**
 * §6.7's rate: at most FOCUS_OUT_MAX focus_out a second per frame. Every
 * message received counts, taken or not, so a frame cannot spend refusals
 * to make room for a later one.
 */
export class FocusOutRate {
  private readonly seen = new Map<string, number[]>();
  private readonly now: () => number;

  constructor(now: () => number = () => performance.now()) {
    this.now = now;
  }

  /** Counts a focus_out from `id`; true while within the rate. */
  take(id: string): boolean {
    const t = this.now();
    for (const [k, v] of this.seen)
      if (k !== id && v.every((x) => t - x >= FOCUS_OUT_WINDOW_MS)) this.seen.delete(k);
    const list = (this.seen.get(id) ?? []).filter((x) => t - x < FOCUS_OUT_WINDOW_MS);
    list.push(t);
    this.seen.set(id, list);
    return list.length <= FOCUS_OUT_MAX;
  }
}

/** What is read when a focus_out arrives. */
export interface FocusOutCheck {
  /** The frame it came from (FrameHost: its window and origin). */
  id: string;
  /** Its pane's kind, as the dashboard knows it: only a terminal's is taken
   * (the second layer; FrameHost's kind check is the first). */
  frameKind: 'terminal' | 'app';
  el: HTMLIFrameElement;
  doc: Document;
  /** The frame the focus guard holds as given the keys by the dashboard. */
  granted: string | null;
  /** Its pane is shown in the current workspace. */
  shown: boolean;
  /** Pane mode can be entered: the Workspaces view (panes) on the page, not
   * full screen, not already in pane mode. */
  open: boolean;
}

/**
 * Whether a terminal's focus_out is taken (§6.7): only from the frame whose
 * iframe is the dashboard's activeElement while its document has the focus,
 * and that holds the keys by the dashboard's own give, shown, with pane mode
 * free to enter. So a frame gives away only its own keys, and only keys the
 * user gave it. (FrameHost checks the kind first; the rate is FocusOutRate's.)
 */
export function focusOutTaken(check: FocusOutCheck): boolean {
  if (check.frameKind !== 'terminal') return false;
  const c = check;
  return c.open && c.shown && c.granted === c.id && c.doc.activeElement === c.el && c.doc.hasFocus();
}
