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

import { useLayoutEffect, useSyncExternalStore } from 'react';

/** The dashboard's routes. The control plane serves index.html for each. */
export type Route =
  | { name: 'home' }
  | { name: 'apps' }
  | { name: 'terminals' }
  | { name: 'workbench' }
  | { name: 'machines' }
  | { name: 'machine'; machineId: string }
  | { name: 'enroll' }
  | { name: 'settings' }
  | { name: 'not-found' };

export type RouteName = Route['name'];

/** Old addresses, kept working: shown as their new page, and the address
 * bar is corrected (history.replaceState, no new history entry). */
export const REDIRECTS: Readonly<Record<string, string>> = {
  '/workspace': '/workbench',
  '/sessions': '/settings',
};

const PAGES: Readonly<Record<string, Route>> = {
  '/': { name: 'home' },
  '/apps': { name: 'apps' },
  '/terminals': { name: 'terminals' },
  '/workbench': { name: 'workbench' },
  '/machines': { name: 'machines' },
  '/enroll': { name: 'enroll' },
  '/settings': { name: 'settings' },
};

const MACHINE_RE = /^\/machines\/([\x21-\x2e\x30-\x7e]{1,255})$/;

export function parseRoute(path: string): Route {
  const page = PAGES[REDIRECTS[path] ?? path];
  if (page !== undefined) return page;
  const m = MACHINE_RE.exec(path);
  if (m?.[1] !== undefined) {
    try {
      return { name: 'machine', machineId: decodeURIComponent(m[1]) };
    } catch {
      return { name: 'not-found' };
    }
  }
  return { name: 'not-found' };
}

/** A machine's page. */
export function machinePath(machineId: string): string {
  return `/machines/${encodeURIComponent(machineId)}`;
}

const listeners = new Set<() => void>();
const subscribe = (fn: () => void): (() => void) => {
  listeners.add(fn);
  window.addEventListener('popstate', fn);
  return () => {
    listeners.delete(fn);
    window.removeEventListener('popstate', fn);
  };
};

const notify = (): void => {
  for (const fn of listeners) fn();
};

export function navigate(path: string): void {
  const to = REDIRECTS[path] ?? path;
  if (to === location.pathname) return;
  history.pushState(null, '', to);
  notify();
}

export function useRoute(): Route {
  const path = useSyncExternalStore(subscribe, () => location.pathname);
  // An old address (a bookmark, the back button): the page shown is already
  // the new one; the address bar follows.
  useLayoutEffect(() => {
    const to = REDIRECTS[path];
    if (to === undefined) return;
    history.replaceState(history.state, '', to + location.search + location.hash);
    notify();
  }, [path]);
  return parseRoute(path);
}
