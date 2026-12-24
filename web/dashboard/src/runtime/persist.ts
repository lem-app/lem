// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Removed at sign-out; a sign-in removes every other user's.

import type { AgentId } from '@/api/types';
import { forgetIntents, hintKey } from '@/lib/own-tab';
import { notifyKey } from './notify';
import { copyKey } from './program-copy';

export const RAIL_KEY = 'lem.workspace.rail.v1.';

export const railKey = (userId: string): string => RAIL_KEY + userId;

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

export type Fold = 'removed' | 'stopped' | 'share-history';

export const OPEN_KEY = 'lem.workspace.open.v1.';

export const openKey = (userId: string, fold: Fold | ''): string => `${OPEN_KEY}${userId}.${fold}`;

export function readOpen(storage: Storage | null, userId: string, fold: Fold): boolean | null {
  try {
    return storage === null ? null : storage.getItem(openKey(userId, fold)) === 'open';
  } catch {
    return null;
  }
}

export function writeOpen(storage: Storage | null, userId: string, fold: Fold, open: boolean): void {
  try {
    if (open) storage?.setItem(openKey(userId, fold), 'open');
    else storage?.removeItem(openKey(userId, fold));
  } catch {
    // Not kept; this page still follows it.
  }
}

export const ELSEWHERE_KEY = 'lem.workspace.elsewhere.v1.';

export const elsewhereKey = (userId: string, tabId: string): string => `${ELSEWHERE_KEY}${userId}.${tabId}`;

export function readElsewhere(storage: Storage | null, userId: string, tabId: string): boolean {
  try {
    return storage?.getItem(elsewhereKey(userId, tabId)) === '1';
  } catch {
    return false;
  }
}

export function writeElsewhere(storage: Storage | null, userId: string, tabId: string, on: boolean): void {
  try {
    if (on) storage?.setItem(elsewhereKey(userId, tabId), '1');
    else storage?.removeItem(elsewhereKey(userId, tabId));
  } catch {
    // Not kept; this page still follows it.
  }
}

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

export const currentKey = (userId: string): string => CURRENT_KEY + userId;

export function readCurrent(storage: Storage | null, userId: string): string {
  try {
    return storage?.getItem(currentKey(userId)) ?? '';
  } catch {
    return '';
  }
}

export function writeCurrent(storage: Storage | null, userId: string, id: string): void {
  try {
    storage?.setItem(currentKey(userId), id);
  } catch {
    // Not kept; this page still follows it.
  }
}

export const AGENT_KEY = 'lem.workspace.agent.v1.';

export const agentKey = (userId: string): string => AGENT_KEY + userId;

export function readAgent(storage: Storage | null, userId: string): string | null {
  try {
    return storage?.getItem(agentKey(userId)) ?? null;
  } catch {
    return null;
  }
}

export function writeAgent(storage: Storage | null, userId: string, agent: AgentId): void {
  try {
    storage?.setItem(agentKey(userId), agent);
  } catch {
    // Not kept; the next session starts as if none had been.
  }
}

export const VIEW_KEY = 'lem.workspace.view.v1.';

export const viewKey = (userId: string): string => VIEW_KEY + userId;

export const SIGNINS_KEY = 'lem.workspace.signins.v1.';

export const signinsKey = (userId: string): string => SIGNINS_KEY + userId;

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

export function writeSignins(storage: Storage | null, userId: string, ids: ReadonlySet<string>): void {
  try {
    storage?.setItem(signinsKey(userId), JSON.stringify([...ids]));
  } catch {
    // Not kept; this page still follows it.
  }
}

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
          k === agentKey(keep) ||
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

export function pageStorage(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}
