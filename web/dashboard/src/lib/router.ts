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

import { useSyncExternalStore } from 'react';

/** The dashboard's routes. The control plane serves index.html for each. */
export type Route =
  | { name: 'machines' }
  | { name: 'machine'; machineId: string }
  | { name: 'enroll' }
  | { name: 'workspace' }
  | { name: 'sessions' }
  | { name: 'not-found' };

const MACHINE_RE = /^\/machines\/([\x21-\x2e\x30-\x7e]{1,255})$/;

export function parseRoute(path: string): Route {
  if (path === '/' || path === '/machines') return { name: 'machines' };
  if (path === '/enroll') return { name: 'enroll' };
  if (path === '/workspace') return { name: 'workspace' };
  if (path === '/sessions') return { name: 'sessions' };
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

const listeners = new Set<() => void>();
const subscribe = (fn: () => void): (() => void) => {
  listeners.add(fn);
  window.addEventListener('popstate', fn);
  return () => {
    listeners.delete(fn);
    window.removeEventListener('popstate', fn);
  };
};

export function navigate(path: string): void {
  if (path === location.pathname) return;
  history.pushState(null, '', path);
  for (const fn of listeners) fn();
}

export function useRoute(): Route {
  const path = useSyncExternalStore(subscribe, () => location.pathname);
  return parseRoute(path);
}
