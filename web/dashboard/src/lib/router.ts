// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useSyncExternalStore } from 'react';
import { SETTINGS_PATH, settingsPageAt, settingsPath, type SettingsPageId } from './settings-pages';

export type Route =
  | { name: 'home' }
  | { name: 'apps' }
  | { name: 'terminals' }
  /** id and pane are the workspace's and its open pane's own IDs, never their names. */
  | { name: 'workspace'; plural?: true; id?: string; pane?: string }
  | { name: 'machines' }
  | { name: 'machine'; machineId: string }
  /** A machine's own link to be added (/add#k=…; main.tsx moves the secret out of the address). */
  | { name: 'add' }
  /** No page: the list, with Account beside it where there is room. */
  | { name: 'settings'; page?: SettingsPageId }
  | { name: 'shared' }
  /** An invitation's link (/i/<share id>#<token>; the token never reaches a server). */
  | { name: 'invitation' }
  /** A resource opened in its own tab: the shell's bounce. The
   * label is checked by the page, not here. */
  | { name: 'tab'; label: string }
  | { name: 'not-found' };

export const WORKSPACES_PATH = '/workspaces';

const PAGES: Readonly<Record<string, Route>> = {
  '/': { name: 'home' },
  '/apps': { name: 'apps' },
  '/terminals': { name: 'terminals' },
  '/workspace': { name: 'workspace' },
  '/workspaces': { name: 'workspace', plural: true },
  '/machines': { name: 'machines' },
  '/add': { name: 'add' },
  [SETTINGS_PATH]: { name: 'settings' },
  '/shared': { name: 'shared' },
  '/i': { name: 'invitation' },
};

// Only what a stored workspace's or pane's ID may be, so an address never carries anything else.
const WORKSPACE_RE = /^\/workspaces\/([A-Za-z0-9_-]{8,32})(?:\/([A-Za-z0-9_-]{8,32}))?$/;

const MACHINE_RE = /^\/machines\/([\x21-\x2e\x30-\x7e]{1,255})$/;

export function parseRoute(path: string): Route {
  const page = PAGES[path];
  if (page !== undefined) return page;
  if (path.startsWith('/tab/')) return { name: 'tab', label: path.slice('/tab/'.length) };
  // The share's ID is for the link's preview only; the page goes by the token.
  if (/^\/i\/[^/]+$/.test(path)) return { name: 'invitation' };
  if (path.startsWith(`${WORKSPACES_PATH}/`)) {
    const [, id, pane] = WORKSPACE_RE.exec(path) ?? [];
    // No workspace has such an ID, so it goes where an unknown one does.
    if (id === undefined) return { name: 'home' };
    return { name: 'workspace', id, ...(pane === undefined ? {} : { pane }) };
  }
  if (path.startsWith(`${SETTINGS_PATH}/`)) {
    const at = settingsPageAt(path);
    return at === undefined ? { name: 'settings' } : { name: 'settings', page: at.id };
  }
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

export function canonicalWorkspace(): boolean {
  const want = WORKSPACES_PATH;
  if (location.pathname === want || PAGES[location.pathname]?.name !== 'workspace') return false;
  history.replaceState(history.state, '', want + location.search + location.hash);
  notify();
  return true;
}

// Puts the page shown in the bar, for an address that has none: one unknown, one whose page has nothing
// here, and the former one of Sharing, which links still carry.
export function settleSettings(page: SettingsPageId | undefined): void {
  const former =
    location.pathname === SETTINGS_PATH && new URLSearchParams(location.search).get('section') === 'sharing';
  const want = settingsPath(page ?? (former ? 'sharing' : undefined));
  if (location.pathname !== want) setAddress(want, 'replace');
}

export function workspacePath(id: string, pane = ''): string {
  return `${WORKSPACES_PATH}/${id}${pane === '' ? '' : `/${pane}`}`;
}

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

// Safari throws on more than 100 changes in 30 seconds (a held arrow key walks the panes faster).
// The address is then left behind until the next change rather than taking the page down.
export function setAddress(path: string, how: 'push' | 'replace'): void {
  try {
    if (how === 'push') history.pushState(null, '', path);
    else history.replaceState(null, '', path);
  } catch {
    return;
  }
  notify();
}

export function navigate(path: string): void {
  if (path === location.pathname) return;
  // Already there: the workspace shown puts its own address in the bar, and a second entry for it
  // would make Back do nothing.
  if (PAGES[path]?.name === 'workspace' && parseRoute(location.pathname).name === 'workspace') return;
  const fromList = location.pathname === SETTINGS_PATH && settingsPageAt(path) !== undefined;
  history.pushState(fromList ? FROM_LIST : null, '', path);
  notify();
}

const FROM_LIST = { from: SETTINGS_PATH };

// Where the list is the entry before, the same step as the browser's Back.
export function backToSettings(): void {
  const state = history.state as Partial<typeof FROM_LIST> | null;
  if (state?.from === FROM_LIST.from) history.back();
  else navigate(SETTINGS_PATH);
}

export function useRoute(): Route {
  return parseRoute(useSyncExternalStore(subscribe, () => location.pathname));
}
