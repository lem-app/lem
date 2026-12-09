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

// The admin pages' routes (docs/design/admin.md §2), all under /admin/, and
// the query string, where a page keeps its filters so that a view can be
// reloaded and pasted into an incident note. An email is never put in it.

import { useCallback, useSyncExternalStore } from 'react';

export const BASE = '/admin';

export type Route =
  | { name: 'overview' }
  | { name: 'users' }
  | { name: 'user'; id: string }
  | { name: 'machines' }
  | { name: 'machine'; id: string }
  | { name: 'enrollments' }
  | { name: 'signups' }
  | { name: 'reports' }
  | { name: 'relay' }
  | { name: 'audit' }
  | { name: 'system' }
  | { name: 'not-found' };

const PAGES: Readonly<Record<string, Route>> = {
  '': { name: 'overview' },
  '/': { name: 'overview' },
  '/users': { name: 'users' },
  '/machines': { name: 'machines' },
  '/enrollments': { name: 'enrollments' },
  '/signups': { name: 'signups' },
  '/reports': { name: 'reports' },
  '/relay': { name: 'relay' },
  '/audit': { name: 'audit' },
  '/system': { name: 'system' },
};

// An id is printable ASCII without '/' (the control plane's ids are
// u_..., m_..., en_...).
const DETAIL_RE = /^\/(users|machines)\/([\x21-\x2e\x30-\x7e]{1,255})$/;

export function parseRoute(path: string): Route {
  if (path !== BASE && !path.startsWith(`${BASE}/`)) return { name: 'not-found' };
  const rest = path.slice(BASE.length);
  const page = PAGES[rest];
  if (page !== undefined) return page;
  const m = DETAIL_RE.exec(rest);
  if (m?.[2] !== undefined) {
    let id: string;
    try {
      id = decodeURIComponent(m[2]);
    } catch {
      return { name: 'not-found' };
    }
    return m[1] === 'users' ? { name: 'user', id } : { name: 'machine', id };
  }
  return { name: 'not-found' };
}

export const userPath = (id: string): string => `${BASE}/users/${encodeURIComponent(id)}`;
export const machinePath = (id: string): string => `${BASE}/machines/${encodeURIComponent(id)}`;

/** A path with a query: the empty and null values left out. */
export function withQuery(
  path: string,
  q: Readonly<Record<string, string | number | null | undefined>>,
): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v === null || v === undefined || v === '') continue;
    p.set(k, String(v));
  }
  const s = p.toString();
  return s === '' ? path : `${path}?${s}`;
}

/** The search string with `updates` applied (null removes a key). */
export function applyQuery(
  search: string,
  updates: Readonly<Record<string, string | number | null | undefined>>,
): string {
  const p = new URLSearchParams(search);
  for (const [k, v] of Object.entries(updates)) {
    if (v === null || v === undefined || v === '') p.delete(k);
    else p.set(k, String(v));
  }
  const s = p.toString();
  return s === '' ? '' : `?${s}`;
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

/** Goes to `url` (a path, with a query or not). `replace` keeps history
 * from filling with every keystroke of a filter. */
export function navigate(url: string, { replace = false }: { replace?: boolean } = {}): void {
  if (url === location.pathname + location.search) return;
  if (replace) history.replaceState(null, '', url);
  else history.pushState(null, '', url);
  if (!replace) window.scrollTo?.(0, 0);
  notify();
}

export function useRoute(): Route {
  return parseRoute(useSyncExternalStore(subscribe, () => location.pathname));
}

/** The page's query string, and a setter that changes some keys and keeps
 * the rest. Filters reset `offset` unless they set it. */
export function useQuery(): [URLSearchParams, (updates: Record<string, string | number | null>) => void] {
  const search = useSyncExternalStore(subscribe, () => location.search);
  const set = useCallback((updates: Record<string, string | number | null>) => {
    const u = 'offset' in updates || 'before' in updates ? updates : { ...updates, offset: null };
    navigate(location.pathname + applyQuery(location.search, u), { replace: true });
  }, []);
  return [new URLSearchParams(search), set];
}

/** The title for a route: `<Page> · Lem admin`; a detail page by its id. */
export function title(route: Route): string {
  const page: Record<Route['name'], string> = {
    overview: 'Overview',
    users: 'Users',
    user: 'User',
    machines: 'Machines',
    machine: 'Machine',
    enrollments: 'Enrollments',
    signups: 'Sign-ups',
    reports: 'Reports',
    relay: 'Relay',
    audit: 'Audit log',
    system: 'System',
    'not-found': 'Page not found',
  };
  const head =
    route.name === 'user' || route.name === 'machine' ? `${page[route.name]} ${route.id}` : page[route.name];
  return `${head} · Lem admin`;
}
