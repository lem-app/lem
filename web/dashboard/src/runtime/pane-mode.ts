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

// While pane mode is on the keys are the dashboard's: it never sends keys into a frame. Leaving
// gives
// them back by the dashboard's own give, so the focus guard and the terminal's gate apply.

import type { Side } from './layout/ops';

// 'frame': entered by a terminal's focus_out, which a compromised terminal can forge at a moment it
// picks, so the user's next keys must not become commands: limited bindings. 'd': the chord in the
// dashboard's own document, a trusted event no frame can forge.
export type Entry = 'frame' | 'd';

// Up, then Enter typed as shell history after a forged focus_out must not move the keys.
export const ENTER_DWELL_MS = 500;

export type PaneKey =
  | { kind: 'select'; side: Side }
  | { kind: 'move'; side: Side }
  | { kind: 'zoom' }
  | { kind: 'split'; side: 'right' | 'bottom' }
  | { kind: 'close' }
  | { kind: 'workspace'; index: number }
  | { kind: 'enter' }
  | { kind: 'unlock' }
  | { kind: 'leave' }
  | { kind: 'none' };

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

const VI: Record<string, Side> = { h: 'left', j: 'bottom', k: 'top', l: 'right' };

// Must match term.js paneChord.
export function isChord(e: KeyLike & { type: string; isTrusted: boolean }): boolean {
  if (e.type !== 'keydown' || !e.isTrusted || e.isComposing === true) return false;
  if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return false;
  return e.code === 'Space' || e.key === ' ';
}

export function paneKey(e: KeyLike, entry: Entry, workspaces: number): PaneKey {
  if (MODIFIERS.has(e.key)) return { kind: 'none' };
  // Repeats are no new key of the user's: never a command, never a way out.
  if (e.repeat) return { kind: 'none' };
  if (e.isComposing === true) return { kind: 'leave' };
  const other = e.ctrlKey || e.altKey || e.metaKey;
  const arrow = ARROWS[e.key];
  const plain = !other && !e.shiftKey;
  if (entry === 'frame') {
    // Limited: the entry may have been forged.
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
  if (e.key === '%') return { kind: 'split', side: 'right' };
  if (e.key === '"') return { kind: 'split', side: 'bottom' };
  if (/^[1-9]$/.test(e.key)) {
    const index = Number(e.key) - 1;
    return index < workspaces ? { kind: 'workspace', index } : { kind: 'leave' };
  }
  return { kind: 'leave' };
}

export function enterAllowed(c: {
  entry: Entry;
  selected: string;
  origin: string | null;
  selectedAt: number;
  now: number;
}): boolean {
  if (c.entry === 'd' || c.selected === c.origin) return true;
  return c.now - c.selectedAt >= ENTER_DWELL_MS;
}

export const FOCUS_OUT_MAX = 4;
export const FOCUS_OUT_WINDOW_MS = 1000;

// Every message counts, taken or not, so a frame cannot spend refusals to make room for a later
// one.
export class FocusOutRate {
  private readonly seen = new Map<string, number[]>();
  private readonly now: () => number;

  constructor(now: () => number = () => performance.now()) {
    this.now = now;
  }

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

export interface FocusOutCheck {
  id: string;
  // A second layer: FrameHost's kind check is the first.
  frameKind: 'terminal' | 'app';
  el: HTMLIFrameElement;
  doc: Document;
  granted: string | null;
  shown: boolean;
  open: boolean;
}

// A frame gives away only its own keys, and only keys the user gave it.
export function focusOutTaken(check: FocusOutCheck): boolean {
  if (check.frameKind !== 'terminal') return false;
  const c = check;
  return c.open && c.shown && c.granted === c.id && c.doc.activeElement === c.el && c.doc.hasFocus();
}
