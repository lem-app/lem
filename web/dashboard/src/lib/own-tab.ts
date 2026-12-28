// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The dashboard never holds the open's key or secret: the tab shell on t<core> does.
// Nothing from a fragment is rendered or put in a URL except i (checked against the land URL), b
// (sent as binding) and n (given back to the tab, in a fragment); w only names a storage key, after
// its syntax is checked.

import { originCore, type OriginIds } from '@lem/runtime/lem-label.js';
import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import type { DashboardConfig } from '@/lib/config';
import { replaceUntilGone } from '@/lib/replace';
import { encodeLook, LOOK_MEMBER } from '@/runtime/look-fragment';
import { savedPrefs } from '@/runtime/term-look';

export const TAB_LABEL_RE = /^t[a-z2-7]{20}$/;
// 16 bytes in base64url: the last character holds 2 bits, hence its class.
const ID16_RE = /^[A-Za-z0-9_-]{21}[AQgw]$/;
// 32 bytes in base64url: the last character holds 4 bits, hence its class.
const B64_32_RE = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
// An uncompressed P-256 point, 65 bytes from 0x04 on.
const POINT_RE = /^B[A-Za-z0-9_-]{85}[AEIMQUYcgkosw048]$/;

export const TAB_PATH_PREFIX = '/tab/';
export const START_PATH = '/__lem/tab/start';
export const LAND_PATH = '/__lem/tab/land';

export function tabPathLabel(pathname: string): string | null {
  if (!pathname.startsWith(TAB_PATH_PREFIX)) return null;
  const label = pathname.slice(TAB_PATH_PREFIX.length);
  return TAB_LABEL_RE.test(label) ? label : null;
}

export function signInReturn(pathname: string): string {
  if (!pathname.startsWith(TAB_PATH_PREFIX)) return pathname;
  return tabPathLabel(pathname) === null ? '/' : pathname;
}

export type TabFragment =
  | { kind: 'none' }
  // lock: the key the tab made for itself, and what it will know this page's answer by. Both are for
  // this open alone and stay out of every request. refused: the tab says a machine turned it away for
  // a lock, which is a reason to ask that machine and evidence of nothing.
  | { kind: 'open'; i: string; b: string; w: string | null; lock?: TabKey; refused?: true }
  | { kind: 'bad'; w: string | null };

export interface TabKey {
  k: string;
  n: string;
}

const MAX_FRAGMENT = 160;
const MAX_KEY_FRAGMENT = 256;
const FIELD: Record<string, RegExp> = {
  i: ID16_RE,
  b: B64_32_RE,
  w: ID16_RE,
  k: POINT_RE,
  n: ID16_RE,
  l: /^1$/,
};

// Anything off-format, repeated or percent-encoded makes the whole fragment bad.
export function parseTabFragment(hash: string): TabFragment {
  const body = hash.startsWith('#') ? hash.slice(1) : hash;
  if (body === '') return { kind: 'none' };
  const seen: Record<string, string> = {};
  let bad = body.length > MAX_KEY_FRAGMENT;
  for (const part of body.slice(0, MAX_KEY_FRAGMENT + 1).split('&')) {
    const eq = part.indexOf('=');
    const k = eq < 0 ? part : part.slice(0, eq);
    const v = eq < 0 ? '' : part.slice(eq + 1);
    const re = Object.hasOwn(FIELD, k) ? FIELD[k] : undefined;
    if (re === undefined || eq < 0 || Object.hasOwn(seen, k) || !re.test(v)) {
      bad = true;
      continue;
    }
    seen[k] = v;
  }
  const w = seen.w ?? null;
  const { i, b, k, n, l } = seen;
  if (bad || i === undefined || b === undefined) return { kind: 'bad', w };
  if (k === undefined && n === undefined) {
    if (body.length > MAX_FRAGMENT || (l !== undefined && w !== null)) return { kind: 'bad', w };
    return l === undefined ? { kind: 'open', i, b, w } : { kind: 'open', i, b, w, refused: true };
  }
  // A key comes only from a tab that this page opened, which has a w.
  if (k === undefined || n === undefined || w === null || l !== undefined) return { kind: 'bad', w };
  return { kind: 'open', i, b, w, lock: { k, n } };
}

export interface TabOpenRecord {
  readonly path: string;
  readonly frag: TabFragment;
  intent: boolean | null;
  move: boolean;
  used: boolean;
  // The one taking of w, shared by every render of this page load.
  taking?: Promise<'none' | 'open' | 'move'>;
}

let captured: TabOpenRecord | null = null;

// Removes the fragment and query before anything else runs, so no later request, log or Referer
// carries them.
export function captureTabOpen(
  loc: Pick<Location, 'pathname' | 'hash' | 'search'>,
  hist: Pick<History, 'replaceState'>,
): TabFragment | null {
  if (!loc.pathname.startsWith(TAB_PATH_PREFIX)) return null;
  const frag = parseTabFragment(loc.hash);
  if (loc.hash !== '' || loc.search !== '') hist.replaceState(null, '', loc.pathname);
  captured = { path: loc.pathname, frag, intent: null, move: false, used: false };
  return frag;
}

export function tabOpenFor(path: string): TabOpenRecord {
  if (captured === null || captured.path !== path)
    captured = { path, frag: { kind: 'none' }, intent: null, move: false, used: false };
  return captured;
}

export function resetTabOpen(): void {
  captured = null;
}

export const INTENT_PREFIX = 'lem.tab.intent.v1.';
export const INTENT_TTL_MS = 60_000;
export const MOVED_PREFIX = 'lem.tab.moved.v1.';
export const MOVED_WATCH_MS = 15_000;
const MAX_INTENTS = 8;

interface Intent {
  label: string;
  user: string;
  at: number;
  move?: true;
}

function readIntent(raw: string | null): Intent | null {
  if (raw === null || raw.length > 512) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
    const keys = Object.keys(v);
    const { label, user, at, move } = v as Record<string, unknown>;
    // Exactly label, user and at, and move only as true.
    if (keys.length !== (move === undefined ? 3 : 4) || (move !== undefined && move !== true)) return null;
    if (typeof label !== 'string' || !TAB_LABEL_RE.test(label)) return null;
    if (typeof user !== 'string' || user === '') return null;
    if (typeof at !== 'number' || !Number.isSafeInteger(at)) return null;
    return move === true ? { label, user, at, move } : { label, user, at };
  } catch {
    return null;
  }
}

const fresh = (at: number, now: number): boolean => now >= at && now - at <= INTENT_TTL_MS;

function pruneIntents(store: Storage, now: number, room: number): void {
  const live: { key: string; at: number }[] = [];
  const gone: string[] = [];
  for (let n = 0; n < store.length; n++) {
    const key = store.key(n);
    if (key !== null && key.startsWith(MOVED_PREFIX)) {
      const at = Number(store.getItem(key));
      if (!Number.isSafeInteger(at) || now < at || now - at > MOVED_WATCH_MS) gone.push(key);
      continue;
    }
    if (key === null || !key.startsWith(INTENT_PREFIX)) continue;
    const it = readIntent(store.getItem(key));
    if (it === null || !fresh(it.at, now)) gone.push(key);
    else live.push({ key, at: it.at });
  }
  live.sort((a, b) => a.at - b.at);
  while (live.length > room) {
    const oldest = live.shift();
    if (oldest !== undefined) gone.push(oldest.key);
  }
  for (const key of gone) store.removeItem(key);
}

export function writeIntent(
  store: Storage | null,
  label: string,
  userId: string,
  now = Date.now(),
  move = false,
): string | null {
  if (store === null || !TAB_LABEL_RE.test(label)) return null;
  try {
    pruneIntents(store, now, MAX_INTENTS - 1);
    const w = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
    const it: Intent = move ? { label, user: userId, at: now, move: true } : { label, user: userId, at: now };
    store.setItem(INTENT_PREFIX + w, JSON.stringify(it));
    return w;
  } catch {
    return null;
  }
}

// Any w found is removed, whatever the outcome; one of any other syntax touches nothing.
export function takeIntentKind(
  store: Storage | null,
  w: string,
  label: string,
  userId: string,
  now = Date.now(),
): 'none' | 'open' | 'move' {
  if (store === null || !ID16_RE.test(w)) return 'none';
  try {
    const key = INTENT_PREFIX + w;
    const it = readIntent(store.getItem(key));
    store.removeItem(key);
    if (it === null || it.label !== label || it.user !== userId || !fresh(it.at, now)) return 'none';
    return it.move === true ? 'move' : 'open';
  } catch {
    return 'none';
  }
}

export function takeIntent(
  store: Storage | null,
  w: string,
  label: string,
  userId: string,
  now = Date.now(),
): boolean {
  return takeIntentKind(store, w, label, userId, now) !== 'none';
}

const INTENT_LOCK = 'lem-tab-intent';

// Two pages with one w: reading and then removing is not one step between them, so they take turns.
export async function takeIntentOnce(
  locks: Pick<LockManager, 'request'> | undefined,
  ...at: Parameters<typeof takeIntentKind>
): Promise<ReturnType<typeof takeIntentKind>> {
  if (locks === undefined) return takeIntentKind(...at);
  return locks.request(INTENT_LOCK, () => takeIntentKind(...at));
}

export function forgetIntents(store: Storage): void {
  const gone: string[] = [];
  for (let n = 0; n < store.length; n++) {
    const key = store.key(n);
    if (key !== null && (key.startsWith(INTENT_PREFIX) || key.startsWith(MOVED_PREFIX))) gone.push(key);
  }
  for (const key of gone) store.removeItem(key);
}

export function markMoved(store: Storage | null, w: string, now = Date.now()): void {
  if (store === null || !ID16_RE.test(w)) return;
  try {
    store.setItem(MOVED_PREFIX + w, String(now));
  } catch {
    // Not kept: the pane stays, as when the tab could not be opened.
  }
}

export function watchMoved(store: Storage | null, w: string, moved: () => void): () => void {
  const key = MOVED_PREFIX + w;
  const onStorage = (e: StorageEvent) => {
    if (store === null || e.storageArea !== store || e.key !== key || e.newValue === null) return;
    stop();
    try {
      store?.removeItem(key);
    } catch {
      // Pruned with the intents.
    }
    moved();
  };
  const timer = setTimeout(() => stop(), MOVED_WATCH_MS);
  function stop() {
    clearTimeout(timer);
    window.removeEventListener('storage', onStorage);
  }
  window.addEventListener('storage', onStorage);
  return stop;
}

// A second restart for the same label this soon, with no bounce between, is a loop: shown instead
// of sent.
const RESTART_KEY = 'lem.tab.restart.v1';
const RESTART_MS = 15_000;

export function mayRestart(store: Storage | null, label: string, now = Date.now()): boolean {
  if (store === null) return true;
  try {
    const prev = store.getItem(RESTART_KEY);
    if (prev !== null) {
      const [l, at] = prev.split(' ');
      if (l === label && now - Number(at) >= 0 && now - Number(at) < RESTART_MS) return false;
    }
    store.setItem(RESTART_KEY, `${label} ${now}`);
  } catch {
    // Not kept: sent anyway.
  }
  return true;
}

export function restartAnswered(store: Storage | null): void {
  try {
    store?.removeItem(RESTART_KEY);
  } catch {
    // Nothing kept.
  }
}

export async function tabLabelFor(ids: OriginIds): Promise<string> {
  return `t${await originCore(ids)}`;
}

export function tabOrigin(label: string, cfg: Pick<DashboardConfig, 'originSuffix' | 'originPort'>): string {
  if (!TAB_LABEL_RE.test(label)) throw new Error('not a t label');
  const host = `${label}.${cfg.originSuffix}`;
  return `https://${host}${cfg.originPort ? `:${cfg.originPort}` : ''}`;
}

// Asks the tab to make a key for Lock. r: the open it started before, whose page of the app it keeps.
export interface LockStart {
  r: string | null;
}

export function startUrl(
  label: string,
  cfg: Pick<DashboardConfig, 'originSuffix' | 'originPort'>,
  w: string | null = null,
  look: string | null = null,
  lock: LockStart | null = null,
): string {
  const members = [
    ...(w === null ? [] : [`w=${w}`]),
    ...(lock === null || w === null ? [] : ['k=1', ...(lock.r === null ? [] : [`r=${lock.r}`])]),
    ...(look === null ? [] : [`${LOOK_MEMBER}=${look}`]),
  ];
  return `${tabOrigin(label, cfg)}${START_PATH}${members.length === 0 ? '' : `#${members.join('&')}`}`;
}

// Exactly this label's land page with this open's i and a code: nothing else is navigated to.
export function landUrlOk(
  url: string,
  label: string,
  cfg: Pick<DashboardConfig, 'originSuffix' | 'originPort'>,
  i: string,
): boolean {
  if (!ID16_RE.test(i)) return false;
  const prefix = `${tabOrigin(label, cfg)}${LAND_PATH}#i=${i}&c=`;
  return url.startsWith(prefix) && B64_32_RE.test(url.slice(prefix.length));
}

// This page's answer to a tab that sent a key, put on the land URL only once that has been checked:
// the handover, or a word: this machine's lock is off, or none is known here, which is not the same.
export function withHandover(land: string, handover: Uint8Array | 'off' | 'none', n: string): string {
  if (!ID16_RE.test(n)) throw new Error('not a tab nonce');
  const answer = typeof handover === 'string' ? `o=${handover}` : `d=${encodeBase64Url(handover)}`;
  return `${land}&${answer}&n=${n}`;
}

export function withName(land: string, name: string | null): string {
  return name === null ? land : `${land}&m=${encodeBase64Url(new TextEncoder().encode(name))}`;
}

export const tabNav = {
  replace: (url: string, stuck?: () => void): void =>
    replaceUntilGone(url, stuck === undefined ? {} : { gaveUp: stuck }),
  open: (url: string): void => {
    window.open(url, '_blank', 'noopener,noreferrer');
  },
};

// The label must be known already: an await here would lose the click the popup needs.
export function openOwnTab(
  store: Storage | null,
  label: string,
  userId: string,
  cfg: Pick<DashboardConfig, 'originSuffix' | 'originPort'>,
  now = Date.now(),
  moved?: () => void,
  holdsLock = false,
): void {
  const w = writeIntent(store, label, userId, now, moved !== undefined);
  // Before the window: its open page may answer before open returns.
  if (w !== null && moved !== undefined) watchMoved(store, w, moved);
  // The tab's origin cannot read this one's storage: the kept appearance goes with it.
  tabNav.open(startUrl(label, cfg, w, encodeLook(savedPrefs()), holdsLock ? { r: null } : null));
}

export const OPENED_KEY = 'lem.tab.opened.v1';

export function markOpened(store: Storage | null): void {
  try {
    store?.setItem(OPENED_KEY, '1');
  } catch {
    // Not kept.
  }
}

export function hasOpened(store: Storage | null): boolean {
  try {
    return store?.getItem(OPENED_KEY) === '1';
  } catch {
    return false;
  }
}

export const SIGN_OUT_LINE =
  'Apps you opened in their own tab keep their data in this browser until you open them here again.';

export const DELEGATED_KEY = 'lem.tab.delegated.v1';

// until: the end of the pass a tab was let in under, in Unix seconds. Only the latest is kept, and it
// outlives the pass: a sign-out here cannot reach the tab.
export function markDelegated(store: Storage | null, until: number): void {
  try {
    if (store !== null && until > (delegatedUntil(store) ?? 0)) store.setItem(DELEGATED_KEY, String(until));
  } catch {
    // Not kept.
  }
}

function delegatedUntil(store: Storage | null): number | null {
  const at = Number(store?.getItem(DELEGATED_KEY) ?? NaN);
  return Number.isSafeInteger(at) && at > 0 && at <= 8_640_000_000_000 ? at : null;
}

// Null once no tab can be let in any more by what it was given.
export function delegatedLine(store: Storage | null, now = Date.now()): string | null {
  try {
    const until = delegatedUntil(store);
    if (until === null || until * 1000 <= now) return null;
    const day = new Date(until * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'long' });
    return `Apps and terminals you opened in their own tab can stay unlocked in this browser until ${day}.`;
  } catch {
    return null;
  }
}

// What sign-out leaves in the tabs opened from this browser; null when none was.
export const signOutLine = (store: Storage | null, now = Date.now()): string | null =>
  delegatedLine(store, now) ?? (hasOpened(store) ? SIGN_OUT_LINE : null);

export function isWebKit(ua: string = typeof navigator === 'undefined' ? '' : navigator.userAgent): boolean {
  return /AppleWebKit\//.test(ua) && !/(?:Chrome|Chromium|HeadlessChrome|Edg|OPR)\//.test(ua);
}

export const HINT_PREFIX = 'lem.workspace.tabhint.v1.';
export const hintKey = (userId: string, resourceId: string): string =>
  `${HINT_PREFIX}${userId}.${resourceId}`;

export function hintDismissed(store: Storage | null, userId: string, resourceId: string): boolean {
  try {
    return store?.getItem(hintKey(userId, resourceId)) === '1';
  } catch {
    return false;
  }
}

export function dismissHint(store: Storage | null, userId: string, resourceId: string): void {
  try {
    store?.setItem(hintKey(userId, resourceId), '1');
  } catch {
    // Not kept: shown again at the next load.
  }
}
