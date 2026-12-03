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
 * The workspace as it was left (docs/design/dashboard-workspace.md §4, "Kept
 * across reloads"): the tabs in order, which tab is in which pane, the
 * layout, the focused pane and whether the rail is shown. One small JSON
 * value in this origin's localStorage, per user (WORKSPACE_KEY + user ID). It
 * holds IDs and names only, never a permit, a key or anything a frame said.
 *
 * Read strictly: a value that is not exactly this shape is dropped whole,
 * never repaired or migrated. Removed at sign-out with the rest
 * (session/signout.ts), and another user's is removed when someone signs in
 * (App.tsx), so no user ever sees another's.
 */

import type { ResourceRef } from '@/api/types';
import type { Layout } from './workspace';

/** The key's prefix; the user's ID follows. */
export const WORKSPACE_KEY = 'lem.workspace.v1.';
/** Tabs kept, at most: a value with more is not one this dashboard wrote. */
export const MAX_TABS = 50;
const MAX_ID = 128;
const MAX_TEXT = 256;
const ID = /^[A-Za-z0-9_-]+$/;
const LAYOUTS: readonly string[] = ['single', 'split', 'stack'];

export interface SavedTab {
  machine: string;
  /** The machine's alias and the resource's name, as last known. */
  alias: string;
  kind: ResourceRef['kind'];
  id: string;
  label: string;
}

export interface SavedWorkspace {
  v: 1;
  tabs: SavedTab[];
  /** Each pane's tab, as an index into tabs. */
  panes: [number | null, number | null];
  layout: Layout;
  focus: 0 | 1;
  rail: boolean;
}

export const workspaceKey = (userId: string): string => WORKSPACE_KEY + userId;

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

/** Exactly these keys, no more and no fewer. */
const hasKeys = (o: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k));

const isId = (x: unknown): x is string => typeof x === 'string' && x.length <= MAX_ID && ID.test(x);
const isText = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && x.length <= MAX_TEXT;
const isLayout = (x: unknown): x is Layout => typeof x === 'string' && LAYOUTS.includes(x);

function parseTab(x: unknown): SavedTab | null {
  if (!isObject(x) || !hasKeys(x, ['machine', 'alias', 'kind', 'id', 'label'])) return null;
  const { machine, alias, kind, id, label } = x;
  if (!isId(machine) || !isId(id) || !isText(alias) || !isText(label)) return null;
  if (kind !== 'terminal' && kind !== 'app') return null;
  return { machine, alias, kind, id, label };
}

/** A pane's tab index: null, or an index into `n` tabs; undefined if neither. */
function paneIndex(p: unknown, n: number): number | null | undefined {
  if (p === null) return null;
  return typeof p === 'number' && Number.isInteger(p) && p >= 0 && p < n ? p : undefined;
}

/** The value, if it is exactly a workspace this dashboard writes; else null. */
export function parseSaved(text: string): SavedWorkspace | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(raw) || !hasKeys(raw, ['v', 'tabs', 'panes', 'layout', 'focus', 'rail'])) return null;
  const { v, tabs: rawTabs, panes, layout, focus, rail } = raw;
  if (v !== 1 || !Array.isArray(rawTabs) || rawTabs.length > MAX_TABS) return null;
  const tabs: SavedTab[] = [];
  for (const t of rawTabs) {
    const tab = parseTab(t);
    if (tab === null) return null;
    tabs.push(tab);
  }
  if (!Array.isArray(panes) || panes.length !== 2) return null;
  const p0 = paneIndex(panes[0], tabs.length);
  const p1 = paneIndex(panes[1], tabs.length);
  if (p0 === undefined || p1 === undefined || (p0 !== null && p0 === p1)) return null;
  if (!isLayout(layout) || (focus !== 0 && focus !== 1) || typeof rail !== 'boolean') return null;
  if (layout === 'single' && (p1 !== null || focus !== 0)) return null;
  return { v: 1, tabs, panes: [p0, p1], layout, focus, rail };
}

/** The user's kept workspace, or null. One that does not parse is removed. */
export function readSaved(storage: Storage, userId: string): SavedWorkspace | null {
  try {
    const text = storage.getItem(workspaceKey(userId));
    if (text === null) return null;
    const saved = parseSaved(text);
    if (saved === null) storage.removeItem(workspaceKey(userId));
    return saved;
  } catch {
    return null; // storage refused (privacy settings): nothing was kept
  }
}

/** Removes every user's kept workspace but `keep`'s (all of them without). */
export function forgetWorkspaces(storage: Storage, keep?: string): void {
  try {
    const gone: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k !== null && k.startsWith(WORKSPACE_KEY) && (keep === undefined || k !== workspaceKey(keep)))
        gone.push(k);
    }
    for (const k of gone) storage.removeItem(k);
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
