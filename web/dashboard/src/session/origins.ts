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
 * ADR-0003 §9.4 bookkeeping: every app origin this profile framed, as
 * {user_id, core}, in the dashboard's own localStorage. Sign-out clears each
 * one; a load for another user clears the other users' entries first.
 * Terminal origins store nothing and are not recorded.
 */

export const ORIGINS_KEY = 'lem.origins.v1';
export const MARKER_KEY = 'lem.signout-pending.v1';

export interface OriginEntry {
  user_id: string;
  core: string;
}

const CORE_RE = /^[a-z2-7]{20}$/;

export function readOrigins(storage: Storage): OriginEntry[] {
  let raw: unknown;
  try {
    raw = JSON.parse(storage.getItem(ORIGINS_KEY) ?? '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: OriginEntry[] = [];
  for (const e of raw as unknown[]) {
    if (e === null || typeof e !== 'object') continue;
    const { user_id: u, core: c } = e as Record<string, unknown>;
    if (typeof u === 'string' && typeof c === 'string' && CORE_RE.test(c)) out.push({ user_id: u, core: c });
  }
  return out;
}

export function writeOrigins(storage: Storage, list: OriginEntry[]): void {
  if (list.length === 0) storage.removeItem(ORIGINS_KEY);
  else storage.setItem(ORIGINS_KEY, JSON.stringify(list));
}

export function recordOrigin(storage: Storage, entry: OriginEntry): void {
  const list = readOrigins(storage);
  if (!list.some((e) => e.user_id === entry.user_id && e.core === entry.core)) {
    list.push(entry);
    writeOrigins(storage, list);
  }
}

export function appOrigin(core: string, suffix: string, port: string): string {
  return `https://a${core}.${suffix}${port ? `:${port}` : ''}`;
}
