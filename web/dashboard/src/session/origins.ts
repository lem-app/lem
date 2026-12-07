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

export interface OriginEntry {
  user_id: string;
  core: string;
}

const CORE_RE = /^[a-z2-7]{20}$/;

export function readOrigins(storage: Storage, key: string = ORIGINS_KEY): OriginEntry[] {
  let raw: unknown;
  try {
    raw = JSON.parse(storage.getItem(key) ?? '[]');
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

export function writeOrigins(storage: Storage, list: OriginEntry[], key: string = ORIGINS_KEY): void {
  if (list.length === 0) storage.removeItem(key);
  else storage.setItem(key, JSON.stringify(list));
}

export function recordOrigin(storage: Storage, entry: OriginEntry): void {
  const list = readOrigins(storage);
  if (!list.some((e) => e.user_id === entry.user_id && e.core === entry.core)) {
    list.push(entry);
    writeOrigins(storage, list);
  }
}

/**
 * When each recorded origin was last framed, by any tab of this profile
 * (ms): an app share's tidy (guest-origins.ts) never moves an origin framed
 * after the list it judged by was asked for. Same storage, same lifetime as
 * the recorded list: sign-out removes it.
 */
export const FRAMED_KEY = 'lem.origins-framed.v1';

const framedKey = (e: OriginEntry) => `${e.user_id} ${e.core}`;

function readFramed(storage: Storage): Record<string, number> {
  try {
    const raw: unknown = JSON.parse(storage.getItem(FRAMED_KEY) ?? '{}');
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>))
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    return out;
  } catch {
    return {};
  }
}

export function markFramed(storage: Storage, entry: OriginEntry, at: number = Date.now()): void {
  const m = readFramed(storage);
  m[framedKey(entry)] = at;
  storage.setItem(FRAMED_KEY, JSON.stringify(m));
}

/** When `entry` was last framed; 0 if never (or not known). */
export function framedAt(storage: Storage, entry: OriginEntry): number {
  return readFramed(storage)[framedKey(entry)] ?? 0;
}

export function forgetFramed(storage: Storage, entries: readonly OriginEntry[]): void {
  const gone = new Set(entries.map(framedKey));
  const m = Object.fromEntries(Object.entries(readFramed(storage)).filter(([k]) => !gone.has(k)));
  if (Object.keys(m).length === 0) storage.removeItem(FRAMED_KEY);
  else storage.setItem(FRAMED_KEY, JSON.stringify(m));
}

export function appOrigin(core: string, suffix: string, port: string): string {
  return `https://a${core}.${suffix}${port ? `:${port}` : ''}`;
}
