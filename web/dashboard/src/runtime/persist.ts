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
 * What of the workspace this browser keeps: whether the resources rail is
 * shown, a preference of this device (a phone has no rail), per user; and
 * which machines' programs may copy to this device's clipboard
 * (program-copy.ts). Everything else about the workspace is the control plane's (GET and
 * PUT /v1/workspace, runtime/workspace-sync.ts), the same on every device.
 * Removed at sign-out, and a sign-in removes every other user's.
 */

import { copyKey } from './program-copy';

export const RAIL_KEY = 'lem.workspace.rail.v1.';

export const railKey = (userId: string): string => RAIL_KEY + userId;

/** Whether the rail is shown: unless the user hid it in this browser. */
export function readRail(storage: Storage | null, userId: string): boolean {
  try {
    return storage?.getItem(railKey(userId)) !== 'hidden';
  } catch {
    return true; // storage refused (privacy settings)
  }
}

export function writeRail(storage: Storage | null, userId: string, shown: boolean): void {
  try {
    if (shown) storage?.removeItem(railKey(userId));
    else storage?.setItem(railKey(userId), 'hidden');
  } catch {
    // Not kept; this page still follows it.
  }
}

/** Removes everything of the workspace this browser holds (any lem.workspace
 * key): every user's but `keep`'s rail preference and program-copy
 * decisions (program-copy.ts), all of it without. */
export function forgetWorkspaces(storage: Storage, keep?: string): void {
  try {
    const gone: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      const kept = keep !== undefined && (k === railKey(keep) || k?.startsWith(copyKey(keep, '')) === true);
      if (k !== null && k.startsWith('lem.workspace') && !kept) gone.push(k);
    }
    for (const k of gone) storage.removeItem(k);
  } catch {
    // Storage refused: nothing could have been kept either.
  }
}

/** This page's localStorage, or null where the browser refuses it. */
export function pageStorage(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}
