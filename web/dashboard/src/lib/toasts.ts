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
 * Short-lived notes in the corner of the signed-in shell: someone joined or
 * left a shared terminal, someone accepted an invitation, access was given,
 * a share was stopped. Each is also read out (the region is aria-live
 * polite). A note with an action stays longer; any can be dismissed. The
 * text is built by the caller from names already cleaned (lib/sharing.ts
 * plain), and rendered as text only.
 */

import { createContext, useCallback, useContext, useSyncExternalStore } from 'react';

export interface Toast {
  id: number;
  text: string;
  /** warning: someone who can type joined. */
  tone?: 'default' | 'warning';
  action?: { label: string; run: () => void };
  /** Stays until dismissed. */
  sticky?: boolean;
  /** At most one note with this key at a time: another is not shown while
   * it is. */
  key?: string;
  /** With key: this note takes the place of the one up with that key. */
  replace?: boolean;
}

/** How long a note stays; one with an action, longer. */
export const TOAST_MS = 6_000;
export const TOAST_ACTION_MS = 12_000;
/** At most this many at once; the oldest goes. */
const MAX = 4;

export class ToastStore {
  private list: readonly Toast[] = [];
  private next = 1;
  private readonly listeners = new Set<() => void>();
  private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): readonly Toast[] => this.list;

  private set(list: readonly Toast[]): void {
    this.list = list;
    for (const fn of this.listeners) fn();
  }

  /** Shows a note; returns its ID. */
  show = (t: Omit<Toast, 'id'>): number => {
    const same = t.key === undefined ? undefined : this.list.find((x) => x.key === t.key);
    if (same !== undefined) {
      if (t.replace !== true) return same.id;
      this.dismiss(same.id);
    }
    const id = this.next++;
    const list = [...this.list, { ...t, id }];
    for (const old of list.slice(0, Math.max(0, list.length - MAX))) this.clearTimer(old.id);
    this.set(list.slice(-MAX));
    if (t.sticky !== true)
      this.timers.set(
        id,
        setTimeout(() => this.dismiss(id), t.action === undefined ? TOAST_MS : TOAST_ACTION_MS),
      );
    return id;
  };

  dismiss = (id: number): void => {
    this.clearTimer(id);
    if (this.list.some((t) => t.id === id)) this.set(this.list.filter((t) => t.id !== id));
  };

  private clearTimer(id: number): void {
    const t = this.timers.get(id);
    if (t !== undefined) clearTimeout(t);
    this.timers.delete(id);
  }

  close(): void {
    for (const id of [...this.timers.keys()]) this.clearTimer(id);
    this.list = [];
  }
}

export const ToastContext = createContext<ToastStore | null>(null);

const none: readonly Toast[] = [];
const noSubscription = () => () => {};

export function useToasts(): readonly Toast[] {
  const store = useContext(ToastContext);
  return useSyncExternalStore(store === null ? noSubscription : store.subscribe, () =>
    store === null ? none : store.getSnapshot(),
  );
}

/** Shows a note; nothing where no store is provided. */
export function useToast(): (t: Omit<Toast, 'id'>) => void {
  const store = useContext(ToastContext);
  return useCallback((t: Omit<Toast, 'id'>) => void store?.show(t), [store]);
}
