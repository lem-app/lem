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

// unknown clears: a key no tab session has held, so it cannot tell why and takes the safe side.
// The mark is written first and goes only once cleared, so a tab closed half way clears at its next
// load.

import { clearOriginInFrame } from '@/session/signout';
import type { End } from './session';

export const CLEAR_MARK = 'lem.tab.clear.v1';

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
