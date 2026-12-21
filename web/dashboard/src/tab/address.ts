// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The shell's first act, before any request: the address becomes /, so a reload, history and a
// session restore all load /.
// A fragment is never kept.

import { validateType } from '@lem/runtime/lem-wire.js';
import { SCHEMA } from '@/api/wire';
import { readoutAsked } from '@/lib/keyboard-readout';
import { takeLook } from '@/runtime/look-fragment';
import type { LookPrefs } from '@/runtime/term-look';

export type Landing =
  | { kind: 'start'; w: string | null }
  | { kind: 'land'; i: string | null; c: string | null; grant: LandGrant | null }
  | { kind: 'front' }
  | { kind: 'deep'; path: string };

// The members of a land fragment that carry the browser's grant, as they came: read only after
// they verify (open.ts readGrant).
export interface LandGrant {
  d: string;
  r: string;
  m: string;
}

export const START_PATH = '/__lem/tab/start';
const MAX_HASH = 512;
// A grant carries the browser's whole roster.
export const MAX_LAND_HASH = 65536;
// 176 bytes, the last character holding 4 bits.
const D_RE = /^[A-Za-z0-9_-]{234}[AEIMQUYcgkosw048]$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

type Check = string | RegExp;
export const LAND_PATH = '/__lem/tab/land';

function fits(check: Check, v: string): boolean {
  if (typeof check !== 'string') return check.test(v);
  try {
    validateType(SCHEMA, check, v);
    return true;
  } catch {
    return false;
  }
}

// Every one of names, and either all of optional or none of them.
function members(
  hash: string,
  names: Record<string, Check>,
  optional: Record<string, Check> = {},
  max = MAX_HASH,
): Record<string, string> | null {
  if (!hash.startsWith('#') || hash.length > max) return null;
  const out: Record<string, string> = {};
  for (const part of hash.slice(1).split('&')) {
    const eq = part.indexOf('=');
    if (eq <= 0) return null;
    const k = part.slice(0, eq);
    const v = part.slice(eq + 1);
    const check = Object.hasOwn(names, k) ? names[k] : Object.hasOwn(optional, k) ? optional[k] : undefined;
    if (check === undefined || Object.hasOwn(out, k) || !fits(check, v)) return null;
    out[k] = v;
  }
  const n = Object.keys(out).length;
  const want = Object.keys(names).length;
  return n === want || n === want + Object.keys(optional).length ? out : null;
}

function loneCode(hash: string): string | null {
  if (!hash.startsWith('#') || hash.length > MAX_LAND_HASH) return null;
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

// The keyboard diagnostic's ask is this page's own: never part of an app's path.
function withoutReadout(search: string): string {
  const parts = search.slice(1).split('&');
  const kept = parts.filter((part) => !readoutAsked(part));
  if (kept.length === parts.length) return search;
  return kept.length === 0 ? '' : `?${kept.join('&')}`;
}

export function readAddress(loc: Pick<Location, 'pathname' | 'search' | 'hash'>): Landing {
  const p = loc.pathname;
  const search = withoutReadout(loc.search);
  if (p === START_PATH)
    return { kind: 'start', w: members(takeLook(loc.hash).rest, { w: 'id16' })?.w ?? null };
  if (p === LAND_PATH) {
    const m = members(
      loc.hash,
      { i: 'id16', c: 'b64_32' },
      { d: D_RE, r: B64URL_RE, m: 'b64_32' },
      MAX_LAND_HASH,
    );
    const grant =
      m?.d !== undefined && m.r !== undefined && m.m !== undefined ? { d: m.d, r: m.r, m: m.m } : null;
    // A code found in a fragment not exactly the CP's is still burnt, so it is dead at once.
    return { kind: 'land', i: m?.i ?? null, c: m?.c ?? loneCode(loc.hash), grant };
  }
  if (/^\/(?:__lem(?:\/|$)|__bb|__bitbang__(?:\/|$))/i.test(p)) return { kind: 'front' };
  if (p === '/' && search === '') return { kind: 'front' };
  return { kind: 'deep', path: p + search };
}

export function captureAddress(
  loc: Pick<Location, 'pathname' | 'search' | 'hash'>,
  hist: Pick<History, 'replaceState'>,
): Landing {
  const found = readAddress(loc);
  if (loc.pathname !== '/' || loc.search !== '' || loc.hash !== '') hist.replaceState(null, '', '/');
  return found;
}

// The appearance the dashboard handed over with a start, checked as storage is; read before
// captureAddress takes the fragment away.
export function readLook(loc: Pick<Location, 'pathname' | 'hash'>): LookPrefs | null {
  return loc.pathname === START_PATH ? takeLook(loc.hash).look : null;
}
