// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The shell's first act, before any request: the address becomes /, so a reload, history and a
// session restore all load /.
// A fragment is never kept, but one: #at=, where an app tab keeps the page its app is on (shell.ts
// mirrors it). Only / ever reaches the host: a browser sends no fragment. A reload in the same tab
// opens that page again without asking only when #at is exactly what this tab wrote into its own
// sessionStorage; any other #at (pasted, bookmarked, from another tab or a link) asks, as a link to
// a path does.

import { validateType } from '@lem/runtime/lem-wire.js';
import { SCHEMA } from '@/api/wire';
import { readoutAsked } from '@/lib/keyboard-readout';
import { takeLook } from '@/runtime/look-fragment';
import type { LookPrefs } from '@/runtime/term-look';

export type Landing =
  | { kind: 'start'; w: string | null }
  | { kind: 'land'; i: string | null; c: string | null; grant: LandGrant | null }
  | { kind: 'front' }
  // path: the app's path and query, then its fragment when it has one. restore: it is this tab's
  // own #at, opened again without asking.
  | { kind: 'deep'; path: string; restore?: true };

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
// The sessionStorage key of the #at this tab wrote last.
export const AT_KEY = 'lem.tab.at';
// An app path, a fragment and their encoding: 3 bytes a byte at most.
const AT_MAX = 3 * (2048 + 512);
// encodeURIComponent's alphabet: no &, = or #, so the member cannot be read as another.
const AT_RE = /^[A-Za-z0-9\-_.!~*'()%]+$/;

// An app's page as the shell carries it: path and query, then the fragment.
export function splitTarget(target: string): { path: string; hash?: string } {
  const i = target.indexOf('#');
  return i < 0 ? { path: target } : { path: target.slice(0, i), hash: target.slice(i) };
}

// The #at value for an app's page; null for one that would not come back exactly.
export function encodeAt(path: string, hash: string | undefined): string | null {
  if (!pageFits(path, hash)) return null;
  const raw = encodeURIComponent(path + (hash ?? ''));
  return raw.length <= AT_MAX ? raw : null;
}

// The page an #at value names, held to the wire's app_path and app_hash; null for any other.
export function decodeAt(raw: string): string | null {
  if (raw.length > AT_MAX || !AT_RE.test(raw)) return null;
  let target: string;
  try {
    target = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (encodeURIComponent(target) !== raw) return null;
  const { path, hash } = splitTarget(target);
  return pageFits(path, hash) ? target : null;
}

function pageFits(path: string, hash: string | undefined): boolean {
  try {
    validateType(SCHEMA, 'app_path', path);
    if (hash !== undefined) validateType(SCHEMA, 'app_hash', hash);
    return true;
  } catch {
    return false;
  }
}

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

// mine: the #at value this tab wrote into its own sessionStorage, if any.
export function readAddress(
  loc: Pick<Location, 'pathname' | 'search' | 'hash'>,
  mine: string | null = null,
): Landing {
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
  if (p === '/' && search === '') {
    // Exactly one member: #at mixed with anything is wiped whole, as any fragment is.
    const raw = loc.hash.startsWith('#at=') ? loc.hash.slice(4) : null;
    const target = raw === null ? null : decodeAt(raw);
    if (raw === null || target === null) return { kind: 'front' };
    return raw === mine ? { kind: 'deep', path: target, restore: true } : { kind: 'deep', path: target };
  }
  return { kind: 'deep', path: p + search };
}

export function captureAddress(
  loc: Pick<Location, 'pathname' | 'search' | 'hash'>,
  hist: Pick<History, 'replaceState'>,
  mine: string | null = null,
): Landing {
  const found = readAddress(loc, mine);
  // This tab's own #at stays: the page it names is the app's still.
  const kept = found.kind === 'deep' && found.restore === true;
  if (!kept && (loc.pathname !== '/' || loc.search !== '' || loc.hash !== ''))
    hist.replaceState(null, '', '/');
  return found;
}

// What this tab wrote last; null when none, or storage is not there.
// The #at this tab wrote, honoured only on a reload of it: a page that leaves the shell, by a link,
// a typed address or another site in this tab, comes back by a fresh navigation, which asks.
// pagehide cannot tell a reload from leaving, so the load judges it, and drops the value otherwise.
export function myAt(
  store: Pick<Storage, 'getItem' | 'removeItem'> | null,
  reloaded: boolean,
): string | null {
  try {
    if (!reloaded) {
      store?.removeItem(AT_KEY);
      return null;
    }
    return store?.getItem(AT_KEY) ?? null;
  } catch {
    return null;
  }
}

// Whether this document came from a reload of the tab, by the navigation's own record.
export function reloadedNow(perf: Pick<Performance, 'getEntriesByType'> | undefined): boolean {
  try {
    const nav = perf?.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    return nav?.type === 'reload';
  } catch {
    return false;
  }
}

// The appearance the dashboard handed over with a start, checked as storage is; read before
// captureAddress takes the fragment away.
export function readLook(loc: Pick<Location, 'pathname' | 'hash'>): LookPrefs | null {
  return loc.pathname === START_PATH ? takeLook(loc.hash).look : null;
}
