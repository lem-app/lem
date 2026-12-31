// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The page each app pane of this browser tab was last on, so a refresh opens it there again. In the
// tab's sessionStorage and nowhere else: a page's address may hold a secret, and neither the stored
// layout nor any request carries it. The app names the page, so what is kept is held to the frame's
// own rule again as it is read: a page of that app's origin, or none.

import { appTarget } from '@lem/runtime/lem-wire.js';
import type { AppPage } from '@/api/types';

export const PAGE_KEY = 'lem.app-page.v1.';

export const pageKey = (userId: string, paneId: string, appId: string): string =>
  `${PAGE_KEY}${userId}.${paneId}.${appId}`;

export function keepPage(store: Storage | null, key: string, page: AppPage): void {
  try {
    store?.setItem(key, page.path + (page.hash ?? ''));
  } catch {
    // Not kept: a refresh opens the app's start page.
  }
}

export function readPage(store: Storage | null, key: string, origin: string): AppPage | undefined {
  let kept: string | null;
  try {
    kept = store?.getItem(key) ?? null;
  } catch {
    return undefined;
  }
  if (kept === null) return undefined;
  const at = kept.indexOf('#');
  const page = at < 0 ? { path: kept } : { path: kept.slice(0, at), hash: kept.slice(at) };
  return appTarget(page.path, page.hash, origin) === null ? undefined : page;
}

function forget(store: Storage | null, gone: (key: string) => boolean): void {
  try {
    if (store === null) return;
    const keys = Array.from({ length: store.length }, (_, i) => store.key(i) ?? '');
    for (const k of keys) if (k.startsWith(PAGE_KEY) && gone(k)) store.removeItem(k);
  } catch {
    // Storage refused: nothing was kept.
  }
}

// A sign-out forgets every page, and a sign-in every other user's.
export function forgetPages(store: Storage | null, keep?: string): void {
  forget(store, (k) => keep === undefined || !k.startsWith(`${PAGE_KEY}${keep}.`));
}

// A pane opened again may have the ID of one that was closed.
export function prunePages(store: Storage | null, userId: string, paneIds: ReadonlySet<string>): void {
  const mine = `${PAGE_KEY}${userId}.`;
  forget(store, (k) => k.startsWith(mine) && !paneIds.has(k.slice(mine.length).split('.')[0] ?? ''));
}
