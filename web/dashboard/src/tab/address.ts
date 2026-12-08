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
 * The tab's address (ADR-0014 §6): always /. The shell's first act, before
 * any request, is to read what it was loaded at and replace it with /, so
 * a reload, back and forward and a session restore all load /. What it
 * found is kept in memory only:
 *
 *   /__lem/tab/start#w=…      an open (§4.2 step 1); only w is read
 *   /__lem/tab/land#i=…&c=…   the landing of an open (step 6); only i and c
 *   / with no query (a fragment alone or none), and any other path under
 *   /__lem/, /__bb or /__bitbang__   the front page
 *   anything else             its path and query, for the interstitial;
 *                             never the fragment
 *
 * Fragment members are taken only when they are exactly the page's own,
 * each once and of its format; anything else is as if none came.
 */

import { validateType } from '@lem/runtime/lem-wire.js';
import { SCHEMA } from '@/api/wire';

export type Landing =
  | { kind: 'start'; w: string | null }
  | { kind: 'land'; i: string | null; c: string | null }
  | { kind: 'front' }
  | { kind: 'deep'; path: string };

export const START_PATH = '/__lem/tab/start';
export const LAND_PATH = '/__lem/tab/land';

/** The members of a fragment, if they are exactly `names`, each once and of
 * its wire type; null otherwise. */
function members(hash: string, names: Record<string, string>): Record<string, string> | null {
  if (!hash.startsWith('#') || hash.length > 512) return null;
  const out: Record<string, string> = {};
  for (const part of hash.slice(1).split('&')) {
    const eq = part.indexOf('=');
    if (eq <= 0) return null;
    const k = part.slice(0, eq);
    const v = part.slice(eq + 1);
    const type = Object.hasOwn(names, k) ? names[k] : undefined;
    if (type === undefined || Object.hasOwn(out, k)) return null;
    try {
      validateType(SCHEMA, type, v);
    } catch {
      return null;
    }
    out[k] = v;
  }
  return Object.keys(out).length === Object.keys(names).length ? out : null;
}

/** The one well-formed c member of a fragment that is otherwise not the
 * CP's, for its burn; null when there is none or more than one. */
function loneCode(hash: string): string | null {
  if (!hash.startsWith('#') || hash.length > 512) return null;
  const cs = hash
    .slice(1)
    .split('&')
    .filter((part) => part.startsWith('c='))
    .map((part) => part.slice(2));
  const c = cs.length === 1 ? cs[0] : undefined;
  if (c === undefined) return null;
  try {
    validateType(SCHEMA, 'b64_32', c);
    return c;
  } catch {
    return null;
  }
}

/** What the shell was loaded at. */
export function readAddress(loc: Pick<Location, 'pathname' | 'search' | 'hash'>): Landing {
  const p = loc.pathname;
  if (p === START_PATH) return { kind: 'start', w: members(loc.hash, { w: 'id16' })?.w ?? null };
  if (p === LAND_PATH) {
    const m = members(loc.hash, { i: 'id16', c: 'b64_32' });
    // A fragment not exactly the CP's opens nothing; a code still found in
    // it is burnt (§4.2 step 7), so it is dead at once wherever it came from.
    return { kind: 'land', i: m?.i ?? null, c: m?.c ?? loneCode(loc.hash) };
  }
  if (/^\/(?:__lem(?:\/|$)|__bb|__bitbang__(?:\/|$))/i.test(p)) return { kind: 'front' };
  // A fragment is never kept (it is the page's own business): / with one
  // alone is the front page, no interstitial (S3-5).
  if (p === '/' && loc.search === '') return { kind: 'front' };
  return { kind: 'deep', path: p + loc.search };
}

/** Reads the address, then makes it / with nothing after it, before
 * anything else runs. */
export function captureAddress(
  loc: Pick<Location, 'pathname' | 'search' | 'hash'>,
  hist: Pick<History, 'replaceState'>,
): Landing {
  const found = readAddress(loc);
  if (loc.pathname !== '/' || loc.search !== '' || loc.hash !== '') hist.replaceState(null, '', '/');
  return found;
}
