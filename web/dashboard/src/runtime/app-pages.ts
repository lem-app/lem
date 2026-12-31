// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// An app's pane is on the page it was last on after a refresh. The app's own frame keeps that page, in
// its own origin, and never tells it here. What is here, in this browser tab's sessionStorage, is the
// random key each pane's page is kept under: once it is forgotten, no frame can find the page.

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { validateType } from '@lem/runtime/lem-wire.js';
import { SCHEMA } from '@/api/wire';

const PREFIX = 'lem.app-page.v1.';

export const pageKeyAt = (userId: string, paneId: string, appId: string): string =>
  `${PREFIX}${userId}.${paneId}.${appId}`;

function fits(key: string): boolean {
  try {
    validateType(SCHEMA, 'id16', key);
    return true;
  } catch {
    return false;
  }
}

// Undefined where storage is refused: the app then opens its start page, as it does without a key.
export function pageKey(
  store: Storage | null,
  userId: string,
  paneId: string,
  appId: string,
): string | undefined {
  if (store === null) return undefined;
  const at = pageKeyAt(userId, paneId, appId);
  try {
    const kept = store.getItem(at);
    if (kept !== null && fits(kept)) return kept;
    const made = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
    store.setItem(at, made);
    return made;
  } catch {
    return undefined;
  }
}

function forget(store: Storage | null, gone: (at: string) => boolean): void {
  try {
    if (store === null) return;
    const all = Array.from({ length: store.length }, (_, i) => store.key(i) ?? '');
    for (const k of all) if (k.startsWith(PREFIX) && gone(k)) store.removeItem(k);
  } catch {
    // Storage refused: nothing was kept.
  }
}

// A sign-out forgets every key, and a sign-in every other user's.
export function forgetPageKeys(store: Storage | null, keep?: string): void {
  forget(store, (k) => keep === undefined || !k.startsWith(`${PREFIX}${keep}.`));
}

// A pane opened again may have the ID of one that was closed.
export function prunePageKeys(store: Storage | null, userId: string, paneIds: ReadonlySet<string>): void {
  const mine = `${PREFIX}${userId}.`;
  forget(store, (k) => k.startsWith(mine) && !paneIds.has(k.slice(mine.length).split('.')[0] ?? ''));
}
