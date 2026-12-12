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
 * shown, a preference of this device (a phone has no rail), per user; which
 * lists' folded parts are open (removed machines, stopped terminals and
 * apps: components/Collapsible.tsx), likewise; which machines'
 * programs may copy to this device's clipboard (program-copy.ts); and which
 * Workspace tabs are open in their own tab in this browser (elsewhere: the
 * pane keeps its place, unconnected, ADR-0014 §13); and which sign-ins this
 * browser has listed (activity.ts).
 * Everything else about the workspace is the control plane's (GET and
 * PUT /v1/workspace, runtime/workspace-sync.ts), the same on every device.
 * Removed at sign-out, and a sign-in removes every other user's.
 */

import { forgetIntents, hintKey } from '@/lib/own-tab';
import { notifyKey } from './notify';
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

/** The folded parts of lists: removed machines, stopped terminals and apps. */
export type Fold = 'removed' | 'stopped';

export const OPEN_KEY = 'lem.workspace.open.v1.';

export const openKey = (userId: string, fold: Fold | ''): string => `${OPEN_KEY}${userId}.${fold}`;

/** Whether the user opened the fold in this browser (closed unless so), or
 * null where storage is refused. */
export function readOpen(storage: Storage | null, userId: string, fold: Fold): boolean | null {
  try {
    return storage === null ? null : storage.getItem(openKey(userId, fold)) === 'open';
  } catch {
    return null;
  }
}

/** Keeps whether the fold is open, where storage allows. */
export function writeOpen(storage: Storage | null, userId: string, fold: Fold, open: boolean): void {
  try {
    if (open) storage?.setItem(openKey(userId, fold), 'open');
    else storage?.removeItem(openKey(userId, fold));
  } catch {
    // Not kept; this page still follows it.
  }
}

export const ELSEWHERE_KEY = 'lem.workspace.elsewhere.v1.';

/** A tab open in its own tab in this browser, per user and Workspace tab
 * ID (the stored workspace's own ID for it, workspace-doc.ts). Only the
 * presence of the key counts; its value is '1'. */
export const elsewhereKey = (userId: string, tabId: string): string => `${ELSEWHERE_KEY}${userId}.${tabId}`;

/** Whether the tab is open in its own tab in this browser. */
export function readElsewhere(storage: Storage | null, userId: string, tabId: string): boolean {
  try {
    return storage?.getItem(elsewhereKey(userId, tabId)) === '1';
  } catch {
    return false;
  }
}

/** Keeps, or forgets, that the tab is open in its own tab. */
export function writeElsewhere(storage: Storage | null, userId: string, tabId: string, on: boolean): void {
  try {
    if (on) storage?.setItem(elsewhereKey(userId, tabId), '1');
    else storage?.removeItem(elsewhereKey(userId, tabId));
  } catch {
    // Not kept; this page still follows it.
  }
}

/** Forgets the user's elsewhere marks of tabs not among `tabIds`. */
export function pruneElsewhere(storage: Storage | null, userId: string, tabIds: ReadonlySet<string>): void {
  try {
    if (storage === null) return;
    const prefix = elsewhereKey(userId, '');
    const gone: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k !== null && k.startsWith(prefix) && !tabIds.has(k.slice(prefix.length))) gone.push(k);
    }
    for (const k of gone) storage.removeItem(k);
  } catch {
    // Storage refused: nothing was kept.
  }
}

export const CURRENT_KEY = 'lem.workspace.current.v1.';

/** This device's current workspace, per user (ADR-0015 §4.6: per device,
 * never synced): the workspace's ID. */
export const currentKey = (userId: string): string => CURRENT_KEY + userId;

/** The current workspace's ID kept in this browser, or ''. */
export function readCurrent(storage: Storage | null, userId: string): string {
  try {
    return storage?.getItem(currentKey(userId)) ?? '';
  } catch {
    return '';
  }
}

/** Keeps the current workspace's ID, where storage allows. */
export function writeCurrent(storage: Storage | null, userId: string, id: string): void {
  try {
    storage?.setItem(currentKey(userId), id);
  } catch {
    // Not kept; this page still follows it.
  }
}

export const VIEW_KEY = 'lem.workspace.view.v1.';

/** How this device draws the workspaces, per user (ADR-0015 step 3): the
 * style and whether the sidebar is shown. Never synced. */
export const viewKey = (userId: string): string => VIEW_KEY + userId;

export const SIGNINS_KEY = 'lem.workspace.signins.v1.';

/** The sign-ins this browser has listed for the user (activity.ts): their
 * public session IDs. Never synced. */
export const signinsKey = (userId: string): string => SIGNINS_KEY + userId;

/** The session IDs recorded, or null when none were (never read here since
 * a sign-in, or storage refused). */
export function readSignins(storage: Storage | null, userId: string): Set<string> | null {
  try {
    const raw = storage?.getItem(signinsKey(userId));
    if (raw == null) return null;
    const ids: unknown = JSON.parse(raw);
    return Array.isArray(ids) ? new Set(ids.filter((i): i is string => typeof i === 'string')) : null;
  } catch {
    return null;
  }
}

/** Records these session IDs, where storage allows. */
export function writeSignins(storage: Storage | null, userId: string, ids: ReadonlySet<string>): void {
  try {
    storage?.setItem(signinsKey(userId), JSON.stringify([...ids]));
  } catch {
    // Not kept; this page still follows it.
  }
}

/** Removes everything of the workspace this browser holds (any lem.workspace
 * key): every user's but `keep`'s rail preference, current workspace, open
 * folds, program-copy decisions (program-copy.ts), Notifications (notify.ts),
 * sign-ins listed (activity.ts) and own-tab lines dismissed
 * (lib/own-tab.ts), all of it without; and without `keep` (a sign-out),
 * every own-tab intent too. */
export function forgetWorkspaces(storage: Storage, keep?: string): void {
  try {
    const gone: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      const kept =
        keep !== undefined &&
        (k === railKey(keep) ||
          k === currentKey(keep) ||
          k === notifyKey(keep) ||
          k === viewKey(keep) ||
          k === signinsKey(keep) ||
          k?.startsWith(copyKey(keep, '')) === true ||
          k?.startsWith(openKey(keep, '')) === true ||
          k?.startsWith(elsewhereKey(keep, '')) === true ||
          k?.startsWith(hintKey(keep, '')) === true);
      if (k !== null && k.startsWith('lem.workspace') && !kept) gone.push(k);
    }
    for (const k of gone) storage.removeItem(k);
    if (keep === undefined) forgetIntents(storage);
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
