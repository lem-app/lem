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
 * How this device draws the workspaces (ADR-0015 step 3): the style
 * (Comfortable, Compact; Focus hides all chrome but compact headers) and
 * whether the sidebar is shown. Kept in this browser per user (persist.ts
 * viewKey, cleared at sign-out), never synced. With nothing kept, Compact on
 * a fine pointer and Comfortable on a coarse one.
 */

import { useSyncExternalStore } from 'react';
import { useLem } from '@/app-context';
import { pageStorage, viewKey } from '@/runtime/persist';

export type PaneStyle = 'comfortable' | 'compact';

export interface ViewPrefs {
  style: PaneStyle;
  focus: boolean;
  sidebar: boolean;
}

const fine = (): boolean => {
  try {
    return window.matchMedia('(pointer: fine)').matches;
  } catch {
    return true;
  }
};

const listeners = new Set<() => void>();
const cache = new Map<string, { raw: string | null; prefs: ViewPrefs }>();

function read(userId: string): ViewPrefs {
  let raw: string | null = null;
  try {
    raw = pageStorage()?.getItem(viewKey(userId)) ?? null;
  } catch {
    raw = null;
  }
  const hit = cache.get(userId);
  if (hit !== undefined && hit.raw === raw) return hit.prefs;
  const base: ViewPrefs = { style: fine() ? 'compact' : 'comfortable', focus: false, sidebar: true };
  let prefs = base;
  if (raw !== null) {
    try {
      const v: unknown = JSON.parse(raw);
      if (typeof v === 'object' && v !== null) {
        const o = v as Record<string, unknown>;
        prefs = {
          style: o.style === 'compact' || o.style === 'comfortable' ? o.style : base.style,
          focus: o.focus === true,
          sidebar: o.sidebar !== false,
        };
      }
    } catch {
      prefs = base;
    }
  }
  cache.set(userId, { raw, prefs });
  return prefs;
}

/** Changes this device's prefs for `userId`. */
export function setViewPrefs(userId: string, p: Partial<ViewPrefs>): void {
  const next = { ...read(userId), ...p };
  try {
    pageStorage()?.setItem(viewKey(userId), JSON.stringify(next));
  } catch {
    // Not kept: this page still follows it.
  }
  cache.set(userId, { raw: JSON.stringify(next), prefs: next });
  for (const fn of listeners) fn();
}

const subscribe = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

/** This device's prefs, and the way to change them. */
export function useViewPrefs(): [ViewPrefs, (p: Partial<ViewPrefs>) => void] {
  const userId = useLem().session.user.id;
  const prefs = useSyncExternalStore(subscribe, () => read(userId));
  return [prefs, (p) => setViewPrefs(userId, p)];
}
