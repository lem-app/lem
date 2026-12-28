// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A browser that is not trusted is left as it was found. The mark is there for a session that ended
// with no page open: the next visit clears what it kept.

import { DELEGATED_KEY, OPENED_KEY } from '@/lib/own-tab';
import {
  BACKOFF_KEY,
  CLEAR_KEY,
  forgetFramed,
  LOGOUT_KEY,
  pendingClears,
  readOrigins,
  writeOrigins,
  type OriginEntry,
} from './origins';

const UNTRUSTED_KEY = 'lem.untrusted.v1';
// Lock's own flags, which say whether its database is to be read: they go with it or not at all.
const LOCK_PREFIX = 'lem.lock';
// What is still to be done, and what the signed-out page has to say of own tabs.
const KEPT: readonly string[] = [LOGOUT_KEY, CLEAR_KEY, BACKOFF_KEY, OPENED_KEY, DELEGATED_KEY];

export function markUntrusted(storage: Storage, userId: string): void {
  try {
    storage.setItem(UNTRUSTED_KEY, userId);
  } catch {
    // Not kept, as nothing else is then.
  }
}

export function markTrusted(storage: Storage): void {
  storage.removeItem(UNTRUSTED_KEY);
}

export function untrustedUser(storage: Storage): string | null {
  try {
    return storage.getItem(UNTRUSTED_KEY);
  } catch {
    return null;
  }
}

// Every app opened here, or those of `which`, is still to be cleared.
export function pendOrigins(storage: Storage, which: (e: OriginEntry) => boolean = () => true): void {
  const pending = pendingClears(storage);
  const recorded = readOrigins(storage);
  const moving = recorded.filter(which);
  for (const e of moving)
    if (!pending.some((p) => p.user_id === e.user_id && p.core === e.core)) pending.push(e);
  writeOrigins(storage, pending, CLEAR_KEY);
  writeOrigins(
    storage,
    recorded.filter((e) => !which(e)),
  );
  forgetFramed(storage, moving);
}

// All that is not named above goes, so that what a later version keeps goes too.
export function forgetBrowser(storage: Storage): void {
  try {
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i));
    for (const k of keys)
      if (k !== null && !KEPT.includes(k) && !k.startsWith(LOCK_PREFIX)) storage.removeItem(k);
  } catch {
    // Storage refused: nothing could have been kept either.
  }
}
