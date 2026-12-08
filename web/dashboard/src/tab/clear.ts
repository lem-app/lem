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
 * What a tab does with its session's end (ADR-0014 §8):
 *
 *   signed_out    clears the app's tab storage: a<core>/__bb/clear framed
 *                 (same-site, so it reaches the tab's partition), cleared
 *                 awaited; then "Signed out of Lem"
 *   share_ended   clears, as the Workspace does for a share
 *   unknown       clears: a key no tab session has held; it cannot tell
 *                 why, so it takes the safe side
 *   expired, gone, replaced, rekeyed, none   never clear
 *
 * A clear owed is marked first, in this origin's localStorage, and the mark
 * goes only once the app's clear page said cleared: a tab closed or
 * reloaded half way clears at its next load, before any frame. A terminal
 * holds nothing to clear (its frame keeps a font size only).
 */

import { clearOriginInFrame } from '@/session/signout';
import type { End } from './session';

export const CLEAR_MARK = 'lem.tab.clear.v1';

/** Whether this end clears the app's tab storage. */
export function endClears(e: End): boolean {
  return e.state === 'signed_out' || e.state === 'share_ended' || e.state === 'unknown';
}

export function markClear(storage: Storage | null): void {
  try {
    storage?.setItem(CLEAR_MARK, '1');
  } catch {
    // Not kept: this page still clears now.
  }
}

export function clearOwed(storage: Storage | null): boolean {
  try {
    return storage?.getItem(CLEAR_MARK) === '1';
  } catch {
    return false;
  }
}

export function clearPaid(storage: Storage | null): void {
  try {
    storage?.removeItem(CLEAR_MARK);
  } catch {
    // Nothing to do.
  }
}

/**
 * Clears the app's storage under this tab (core: this host's), the mark
 * kept until it did. Resolves whether it cleared.
 */
export async function clearApp(
  storage: Storage | null,
  core: string,
  suffix: string,
  port: string,
  clear: typeof clearOriginInFrame = clearOriginInFrame,
): Promise<boolean> {
  markClear(storage);
  const ok = await clear({ user_id: '', core }, suffix, port);
  if (ok) clearPaid(storage);
  return ok;
}
