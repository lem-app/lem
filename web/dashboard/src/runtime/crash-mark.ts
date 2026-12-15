// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A page that ends in the ordinary way (closed, reloaded, navigated) clears its mark on pagehide;
// one whose process died does not. The mark is in sessionStorage, so the reload of that very tab
// finds it, and no other tab does. Someone else's app could be what killed the page, so the load
// that finds the mark starts none (runtime/workspace.ts): otherwise it would die again on every
// reload, with no way in for the user.

import { tabStorage } from '@/lib/sharing';

const KEY = 'lem.running';

// Whether the page that held this tab before left its mark; then sets this page's own. Without
// storage there is no mark and nothing is held back.
export function beginRunning(store: Storage | null, win: Pick<Window, 'addEventListener'>): boolean {
  if (store === null) return false;
  let found = false;
  try {
    found = store.getItem(KEY) !== null;
    store.setItem(KEY, '1');
  } catch {
    return found;
  }
  win.addEventListener('pagehide', () => {
    try {
      store.removeItem(KEY);
    } catch {
      // Nothing to clear it with: the next load holds shared apps back, which is the safe side.
    }
  });
  // A page kept for the back button runs again when it is shown from there.
  win.addEventListener('pageshow', (e) => {
    if (!(e as PageTransitionEvent).persisted) return;
    try {
      store.setItem(KEY, '1');
    } catch {
      // As without storage.
    }
  });
  return found;
}

let page: boolean | null = null;

// Once per page: a second sign-in in the same page would otherwise find the page's own mark.
export function stoppedUnexpectedly(): boolean {
  page ??= typeof window === 'undefined' ? false : beginRunning(tabStorage(), window);
  return page;
}
