// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Which sessions of a terminal multiplexer this browser lists and opens: that of the pane with the
// focus, or that of every pane. Kept in this browser, and told to the user's own machines alone.

export type PanesMode = 'focused' | 'every';

export const PANES_KEY = 'lem.sessions.panes.v1';
export const DEFAULT_PANES: PanesMode = 'every';

const clean = (v: unknown): PanesMode => (v === 'focused' || v === 'every' ? v : DEFAULT_PANES);

let now: PanesMode | null = null;
let watching = false;
const listeners = new Set<() => void>();

function changed(): void {
  for (const fn of [...listeners]) fn();
}

function watch(): void {
  if (watching) return;
  watching = true;
  window.addEventListener('storage', (e) => {
    if (e.key !== PANES_KEY && e.key !== null) return;
    now = null;
    changed();
  });
}

export function panesMode(): PanesMode {
  if (now !== null) return now;
  try {
    now = clean(localStorage.getItem(PANES_KEY));
  } catch {
    now = DEFAULT_PANES;
  }
  return now;
}

export function setPanesMode(mode: PanesMode): void {
  if (mode === panesMode()) return;
  now = mode;
  try {
    localStorage.setItem(PANES_KEY, mode);
  } catch {
    // Kept for this page only.
  }
  changed();
}

export function onPanesMode(fn: () => void): () => void {
  watch();
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// For tests.
export function resetPanesMode(): void {
  now = null;
  changed();
}
