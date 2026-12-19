// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A page that ends in the ordinary way (closed, reloaded, navigated) clears its mark on pagehide;
// one whose process died does not. The mark is in sessionStorage, so the reload of that very tab
// finds it, and no other tab does. Someone else's app could be what killed the page, so the load
// that finds the mark starts none of those it would have started (runtime/workspace.ts):
// otherwise it would die again on every reload, with no way in for the user.
//
// A browser that discards a background tab, or a phone that ends a background page, fires no
// pagehide and keeps sessionStorage. So the mark is held only while the page is shown: a page
// ended in the background leaves none, and one that dies in front of its user still does.

import { tabStorage } from '@/lib/sharing';

const KEY = 'lem.running';

type Doc = Pick<Document, 'visibilityState' | 'addEventListener'> & { wasDiscarded?: boolean };

// Whether the page that held this tab before left its mark; then sets this page's own. Without
// storage there is no mark and nothing is held back.
export function beginRunning(
  store: Storage | null,
  win: Pick<Window, 'addEventListener'>,
  doc: Doc,
): boolean {
  if (store === null) return false;
  const mark = (on: boolean) => {
    try {
      if (on) store.setItem(KEY, '1');
      else store.removeItem(KEY);
    } catch {
      // Not set: as without storage. Not cleared: the next load holds shared apps back, which is
      // the safe side.
    }
  };
  let found: boolean;
  try {
    // The browser itself says when it took the page away to save memory.
    found = store.getItem(KEY) !== null && doc.wasDiscarded !== true;
  } catch {
    return false;
  }
  mark(doc.visibilityState === 'visible');
  doc.addEventListener('visibilitychange', () => mark(doc.visibilityState === 'visible'));
  win.addEventListener('pagehide', () => mark(false));
  // A page kept for the back button runs again when it is shown from there.
  win.addEventListener('pageshow', (e) => {
    if ((e as PageTransitionEvent).persisted) mark(doc.visibilityState === 'visible');
  });
  return found;
}

let page: boolean | null = null;

// Once per page: a second sign-in in the same page would otherwise find the page's own mark.
export function stoppedUnexpectedly(): boolean {
  page ??= typeof window === 'undefined' ? false : beginRunning(tabStorage(), window, document);
  return page;
}
