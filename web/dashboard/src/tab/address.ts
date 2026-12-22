// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The shell's first act, before any request: the address becomes /, so a reload, history and a
// session restore all load /.
// A fragment is never kept, but one: #at=, where an app tab keeps the page its app is on (shell.ts
// mirrors it). Only / ever reaches the host: a browser sends no fragment. A reload in the same tab
// opens that page again without asking only when #at is exactly what this tab wrote into its own
// sessionStorage; any other #at (pasted, bookmarked, from another tab or a link) asks, as a link to
// a path does.

import { decodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { validateType } from '@lem/runtime/lem-wire.js';
import { SCHEMA } from '@/api/wire';
import { readoutAsked } from '@/lib/keyboard-readout';
import { takeLook } from '@/runtime/look-fragment';
import type { LookPrefs } from '@/runtime/term-look';

export type Landing =
  // lock: the dashboard asks for a key of this tab's own; r names the earlier open whose page is kept.
  | { kind: 'start'; w: string | null; lock?: { r: string | null } }
  // lock: the dashboard's answer to that key, as it came. off: that machine's lock
  // is off. none: the dashboard knows of no lock.
  | {
      kind: 'land';
      i: string | null;
      c: string | null;
      lock?: { n: string; d: string; word?: never } | { n: string; word: 'off' | 'none'; d?: never };
      // What the dashboard calls the terminal or app: the control plane, asked by this tab, cannot say.
      name?: string;
    }
  | { kind: 'front' }
  // path: the app's path and query, then its fragment when it has one. restore: it is this tab's
  // own #at, opened again without asking.
  | { kind: 'deep'; path: string; restore?: true };

export const START_PATH = '/__lem/tab/start';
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

const MAX_MEMBERS = 512;
// The largest handover, a pass signed together with the largest Change, is about 32,000 characters.
const MAX_HANDOVER = 40_000;
const OWN_TYPES: Record<string, RegExp> = {
  one: /^1$/,
  word: /^(?:off|none)$/,
  handover: /^[A-Za-z0-9_-]+$/,
};

function members(
  hash: string,
  names: Record<string, string>,
  max = MAX_MEMBERS,
): Record<string, string> | null {
  if (!hash.startsWith('#') || hash.length > max) return null;
  const out: Record<string, string> = {};
  for (const part of hash.slice(1).split('&')) {
    const eq = part.indexOf('=');
    if (eq <= 0) return null;
    const k = part.slice(0, eq);
    const v = part.slice(eq + 1);
    const type = Object.hasOwn(names, k) ? names[k] : undefined;
    if (type === undefined || Object.hasOwn(out, k)) return null;
    if (!(OWN_TYPES[type]?.test(v) ?? fits(type, v))) return null;
    out[k] = v;
  }
  return Object.keys(out).length === Object.keys(names).length ? out : null;
}

function fits(type: string, v: string): boolean {
  try {
    validateType(SCHEMA, type, v);
    return true;
  } catch {
    return false;
  }
}

function readStart(hash: string): Landing {
  const m =
    members(hash, { w: 'id16' }) ??
    members(hash, { w: 'id16', k: 'one' }) ??
    members(hash, { w: 'id16', k: 'one', r: 'id16' });
  const w = m?.w ?? null;
  return m?.k === undefined ? { kind: 'start', w } : { kind: 'start', w, lock: { r: m.r ?? null } };
}

function readLand(address: string): Landing {
  const { rest: hash, name } = takeName(address);
  const found = readLandRest(hash);
  return found.kind === 'land' && found.i !== null && name !== null ? { ...found, name } : found;
}

// The last member, and never a reason to refuse the rest.
function takeName(hash: string): { rest: string; name: string | null } {
  const m = /^(.*)&m=([A-Za-z0-9_-]{1,86})$/.exec(hash);
  if (m === null) return { rest: hash, name: null };
  const [, rest = '', raw = ''] = m;
  try {
    const name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(decodeBase64Url(raw));
    return { rest, name: fits('label', name) ? name : null };
  } catch {
    return { rest, name: null };
  }
}

function readLandRest(hash: string): Landing {
  const plain = { i: 'id16', c: 'b64_32' };
  const m =
    members(hash, plain) ??
    members(hash, { ...plain, n: 'id16', o: 'word' }) ??
    members(hash, { ...plain, n: 'id16', d: 'handover' }, MAX_MEMBERS + MAX_HANDOVER);
  // A code found in a fragment not exactly the dashboard's is still burnt, so it is dead at once.
  if (m === null) return { kind: 'land', i: null, c: loneCode(hash) };
  const { i = null, c = null, n } = m;
  if (n === undefined) return { kind: 'land', i, c };
  const word = m.o === 'off' ? 'off' : 'none';
  return { kind: 'land', i, c, lock: m.d === undefined ? { n, word } : { n, d: m.d } };
}

// Whatever its length: what makes a fragment too long must not save its code.
function loneCode(hash: string): string | null {
  const cs = hash
    .slice(1)
    .split('&')
    .filter((part) => part.startsWith('c='))
    .map((part) => part.slice(2));
  const c = cs.length === 1 ? cs[0] : undefined;
  return c !== undefined && fits('b64_32', c) ? c : null;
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
  if (p === START_PATH) return readStart(takeLook(loc.hash).rest);
  if (p === LAND_PATH) return readLand(loc.hash);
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
