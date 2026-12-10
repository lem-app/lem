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
  | { name: 'home' }
  | { name: 'apps' }
  | { name: 'terminals' }
  /** The workspace; `plural`: at /workspaces, the view's path with
   * LEM_PANES on (ADR-0015 §3.5), where /workspace redirects. */
  | { name: 'workspace'; plural?: true }
  | { name: 'machines' }
  | { name: 'machine'; machineId: string }
  | { name: 'enroll' }
  | { name: 'settings' }
  /** Shared with me (only while sharing is on). */
  | { name: 'shared' }
  /** An invitation's link (/i#<token>; the token never reaches a server). */
  | { name: 'invitation' }
  /** A resource opened in its own tab: the shell's bounce (ADR-0014 §4.2
   * step 4). The label is checked by the page, not here. */
  | { name: 'tab'; label: string }
  | { name: 'not-found' };

const PAGES: Readonly<Record<string, Route>> = {
  '/': { name: 'home' },
  '/apps': { name: 'apps' },
  '/terminals': { name: 'terminals' },
  '/workspace': { name: 'workspace' },
  '/workspaces': { name: 'workspace', plural: true },
  '/machines': { name: 'machines' },
  '/enroll': { name: 'enroll' },
  '/settings': { name: 'settings' },
  '/shared': { name: 'shared' },
  '/i': { name: 'invitation' },
};

const MACHINE_RE = /^\/machines\/([\x21-\x2e\x30-\x7e]{1,255})$/;

export function parseRoute(path: string): Route {
  const page = PAGES[path];
  if (page !== undefined) return page;
  if (path.startsWith('/tab/')) return { name: 'tab', label: path.slice('/tab/'.length) };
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

/** The Workspaces view's path with LEM_PANES on (ADR-0015 §3.5). With it
 * off the view stays at /workspace, where this path redirects. */
export const WORKSPACES_PATH = '/workspaces';

/** Puts the address bar on the path the view has under the switch, in
 * place (no history entry): /workspace becomes /workspaces with it on, and
 * back with it off (a link kept from a day it was on). True if it did. */
export function canonicalWorkspace(panes: boolean): boolean {
  const want = panes ? WORKSPACES_PATH : '/workspace';
  if (location.pathname === want || PAGES[location.pathname]?.name !== 'workspace') return false;
  history.replaceState(history.state, '', want + location.search + location.hash);
  notify();
  return true;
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
  if (path === location.pathname) return;
  history.pushState(null, '', path);
  notify();
}

export function useRoute(): Route {
  return parseRoute(useSyncExternalStore(subscribe, () => location.pathname));
}
