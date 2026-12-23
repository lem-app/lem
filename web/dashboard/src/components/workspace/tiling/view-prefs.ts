// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useSyncExternalStore } from 'react';
import { useLem } from '@/app-context';
import { pageStorage, viewKey } from '@/runtime/persist';

export type PaneStyle = 'comfortable' | 'compact';

export interface ViewPrefs {
  style: PaneStyle;
  focus: boolean;
  sidebar: boolean;
}

// Focus is Compact with the sidebar away.
export const edgeToEdge = (p: ViewPrefs): boolean => p.focus || p.style === 'compact';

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
  let raw: string | null;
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

export function useViewPrefs(): [ViewPrefs, (p: Partial<ViewPrefs>) => void] {
  const userId = useLem().session.user.id;
  const prefs = useSyncExternalStore(subscribe, () => read(userId));
  return [prefs, (p) => setViewPrefs(userId, p)];
}
