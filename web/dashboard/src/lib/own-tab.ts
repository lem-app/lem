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
 * Resources in their own tab, the dashboard's side (ADR-0014 §4.2). The tab
 * shell on t<core> holds the open's key and secret; the dashboard never
 * does. It only:
 *
 *   - writes the Workspace's intent (lem.tab.intent.v1.<w>: the label, the
 *     user, the time, and move when the open moves a pane; single use,
 *     60 s) and opens https://t<core>…/__lem/tab/start#w=<w> with noopener,
 *     in the click;
 *   - at /tab/<label>#i=<i>&b=<b>[&w=<w>] (the shell's bounce), reads and
 *     removes the fragment before anything else, resolves the label through
 *     the control plane, and with a fresh intent of its own (or the confirm
 *     page's armed Open) mints a code bound to b and goes to the land URL
 *     the control plane built, with location.replace;
 *   - when that code was minted for a moving intent, writes
 *     lem.tab.moved.v1.<w>, and the Workspace page that opened the window,
 *     listening 15 s, closes the pane (watchMoved). That is at the mint:
 *     before the shell exchanges the code and before the tab connects. A
 *     tab that fails after it shows its failure, with Open again where it
 *     can and Workspaces; the pane comes back in one click, from the
 *     machine page or, for a guest, Shared with you (ADR-0014 §13).
 *
 * Nothing from a fragment is rendered or put in a URL but i (echoed by the
 * control plane in the land URL, which is checked to be exactly that) and
 * b (sent as binding); w only names a key of this origin's storage, after
 * its syntax is checked.
 */

import { originCore, type OriginIds } from '@lem/runtime/lem-label.js';
import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import type { DashboardConfig } from '@/lib/config';
import { replaceUntilGone } from '@/lib/replace';

/** A t label: the tab shell's host's first label. */
export const TAB_LABEL_RE = /^t[a-z2-7]{20}$/;
/** 16 random bytes in base64url (the contract's id16): i and w. */
const ID16_RE = /^[A-Za-z0-9_-]{21}[AQgw]$/;
/** 32 bytes in base64url (the contract's b64_32): b, and the code. */
const B64_32_RE = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

/** The dashboard's page for a t label. */
export const TAB_PATH_PREFIX = '/tab/';
/** The shell's start and land pages, on its own origin. */
export const START_PATH = '/__lem/tab/start';
export const LAND_PATH = '/__lem/tab/land';

/** /tab/<label> exactly: the label; null for anything else. */
export function tabPathLabel(pathname: string): string | null {
  if (!pathname.startsWith(TAB_PATH_PREFIX)) return null;
  const label = pathname.slice(TAB_PATH_PREFIX.length);
  return TAB_LABEL_RE.test(label) ? label : null;
}

/** Where a sign-in on `pathname` returns: a /tab/ page only when it is
 * /tab/<label> exactly, else the home page; any other path as it is (the
 * control plane takes local paths only, ADR-0014 §4.2 step 4). */
export function signInReturn(pathname: string): string {
  if (!pathname.startsWith(TAB_PATH_PREFIX)) return pathname;
  return tabPathLabel(pathname) === null ? '/' : pathname;
}

// ---- the fragment -----------------------------------------------------------

/**
 * What /tab/<label>'s fragment said:
 *   none  no fragment (a typed address, or after a sign-in)
 *   open  the shell's bounce: i and b, and w from a Workspace open
 *   bad   anything else; w is kept only to remove its intent
 */
export type TabFragment =
  | { kind: 'none' }
  | { kind: 'open'; i: string; b: string; w: string | null }
  | { kind: 'bad'; w: string | null };

const MAX_FRAGMENT = 160;
const FIELD: Record<string, RegExp> = { i: ID16_RE, b: B64_32_RE, w: ID16_RE };

/**
 * The fragment, strictly: members i, b and w only, each at most once, each
 * exactly its format (no percent-encoding, no other character), i and b
 * together. Anything else is bad, whole.
 */
export function parseTabFragment(hash: string): TabFragment {
  const body = hash.startsWith('#') ? hash.slice(1) : hash;
  if (body === '') return { kind: 'none' };
  const seen: Record<string, string> = {};
  let bad = body.length > MAX_FRAGMENT;
  for (const part of body.slice(0, MAX_FRAGMENT + 1).split('&')) {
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
  const { i, b } = seen;
  if (bad || i === undefined || b === undefined) return { kind: 'bad', w };
  return { kind: 'open', i, b, w };
}

/** One page load's /tab/ open, in this page's memory only. */
export interface TabOpenRecord {
  readonly path: string;
  readonly frag: TabFragment;
  /** The intent of the fragment's w, taken (removed) once: whether it was
   * a fresh one for this label and user; null until taken. */
  intent: boolean | null;
  /** That intent moves a pane: a minted code marks it (markMoved). */
  move: boolean;
  /** A code was asked for, or a restart sent: never again in this page. */
  used: boolean;
}

let captured: TabOpenRecord | null = null;

/**
 * Before anything else runs (main.tsx): on a /tab/ path, reads the
 * fragment and removes it, and the query, from the address bar
 * (replaceState), so no later request, log or Referer carries it. The
 * fragment is kept in this page's memory only: a sign-in loses it.
 */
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

/** This page's open for `path`: the one captured at load, or (reached
 * without a load) one with no fragment. */
export function tabOpenFor(path: string): TabOpenRecord {
  if (captured === null || captured.path !== path)
    captured = { path, frag: { kind: 'none' }, intent: null, move: false, used: false };
  return captured;
}

/** Tests: forget the captured open. */
export function resetTabOpen(): void {
  captured = null;
}

// ---- the Workspace's intent -----------------------------------------------

export const INTENT_PREFIX = 'lem.tab.intent.v1.';
export const INTENT_TTL_MS = 60_000;
/**
 * The open page's word to the Workspace that opened it (markMoved,
 * watchMoved): the control plane minted the code of the tab a moving
 * intent w named, so the pane it came from closes. Same origin, this
 * browser's localStorage: the Workspace's page hears it as a storage
 * event. Nothing crosses to t<core>.
 */
export const MOVED_PREFIX = 'lem.tab.moved.v1.';
/** How long the Workspace waits for it. An open takes a second or two; a
 * pane never goes long after the click (a popup allowed late, say): a
 * later mark moves nothing, and is pruned. */
export const MOVED_WATCH_MS = 15_000;
/** Intents kept at once, at most: the oldest go first. */
const MAX_INTENTS = 8;

interface Intent {
  label: string;
  user: string;
  at: number;
  /** The open moves a pane (watchMoved); absent otherwise. */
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

/** Removes expired and unreadable intents, then the oldest past `room`;
 * and any moved mark no page took (watchMoved). */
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

/**
 * The Workspace's "Open in its own tab", in its click: an intent for the
 * label, under a w that exists only here and in the URL of the window it
 * opens. Null when storage refuses it (the open then gets the confirm page).
 * With move, the open moves a pane: its minted code is marked (markMoved).
 */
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

/**
 * Takes the intent named by `w` (any w found is removed, whatever the
 * outcome): 'open' or, for one that moves a pane, 'move', only for an
 * intent of this label and user, at most 60 s old; 'none' otherwise. A w
 * of any other syntax names nothing and touches nothing.
 */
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

/** takeIntentKind, as whether the intent was this label's and user's. */
export function takeIntent(
  store: Storage | null,
  w: string,
  label: string,
  userId: string,
  now = Date.now(),
): boolean {
  return takeIntentKind(store, w, label, userId, now) !== 'none';
}

/** Sign-out: every intent goes, and every moved mark. */
export function forgetIntents(store: Storage): void {
  const gone: string[] = [];
  for (let n = 0; n < store.length; n++) {
    const key = store.key(n);
    if (key !== null && (key.startsWith(INTENT_PREFIX) || key.startsWith(MOVED_PREFIX))) gone.push(key);
  }
  for (const key of gone) store.removeItem(key);
}

// ---- "Open in its own tab" is a move -----------------------------------------

/** The open page, once its code is minted for the moving intent w. */
export function markMoved(store: Storage | null, w: string, now = Date.now()): void {
  if (store === null || !ID16_RE.test(w)) return;
  try {
    store.setItem(MOVED_PREFIX + w, String(now));
  } catch {
    // Not kept: the pane stays, as when the tab could not be opened.
  }
}

/**
 * The Workspace, after its click opened a window for the moving intent w:
 * calls moved once if that tab's code is minted within MOVED_WATCH_MS
 * (before the tab connects: ADR-0014 §13), never if the window was
 * blocked, the open refused or the tab never got that far. Only a mark
 * in store (this origin's localStorage) counts. Returns the stop.
 */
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

// ---- a restart without a fragment -------------------------------------------

/** In this browser tab's sessionStorage: the last restart sent to a
 * shell. A second for the same label this soon, with no bounce from the
 * shell between, is a loop, and is shown instead of sent. */
const RESTART_KEY = 'lem.tab.restart.v1';
const RESTART_MS = 15_000;

/** Whether a restart to `label` may be sent now; records it if so. */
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

/** The shell bounced back with an open: a later restart is no loop. */
export function restartAnswered(store: Storage | null): void {
  try {
    store?.removeItem(RESTART_KEY);
  } catch {
    // Nothing kept.
  }
}

// ---- origins and URLs --------------------------------------------------------

/** The resource's t label for the signed-in user, computed as for frames
 * (ADR-0003 §3; ADR-0014 §3): the core with the prefix t. */
export async function tabLabelFor(ids: OriginIds): Promise<string> {
  return `t${await originCore(ids)}`;
}

/** The shell's origin: https, the label under the origin suffix, the
 * configured port. Throws for anything but a t label. */
export function tabOrigin(label: string, cfg: Pick<DashboardConfig, 'originSuffix' | 'originPort'>): string {
  if (!TAB_LABEL_RE.test(label)) throw new Error('not a t label');
  const host = `${label}.${cfg.originSuffix}`;
  return `https://${host}${cfg.originPort ? `:${cfg.originPort}` : ''}`;
}

/** The shell's start page, with the Workspace's w when there is one. */
export function startUrl(
  label: string,
  cfg: Pick<DashboardConfig, 'originSuffix' | 'originPort'>,
  w: string | null = null,
): string {
  return `${tabOrigin(label, cfg)}${START_PATH}${w === null ? '' : `#w=${w}`}`;
}

/**
 * Whether the land URL the control plane answered is exactly this label's
 * land page with this open's i and a code: nothing else is navigated to.
 */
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

/** Leaving the dashboard for a tab; tests replace these. */
export const tabNav = {
  /** The bounce to the shell (no history entry), asked again while this
   * page stays (lib/replace.ts); stuck, if it never left. */
  replace: (url: string, stuck?: () => void): void =>
    replaceUntilGone(url, stuck === undefined ? {} : { gaveUp: stuck }),
  /** A new top-level tab, with no opener and no referrer. */
  open: (url: string): void => {
    window.open(url, '_blank', 'noopener,noreferrer');
  },
};

/**
 * "Open in its own tab" in the Workspace's chrome, in the click (the popup
 * needs it): the intent, then the window. The label must be known already
 * (useTabLabel): an await here would lose the click. With moved, the open
 * is a move: moved runs once that tab's code is minted (watchMoved), and
 * not at all when it is not; without, no mark is asked for.
 */
export function openOwnTab(
  store: Storage | null,
  label: string,
  userId: string,
  cfg: Pick<DashboardConfig, 'originSuffix' | 'originPort'>,
  now = Date.now(),
  moved?: () => void,
): void {
  // Only an open that moves a pane asks for the mark: none is left for nobody.
  const w = writeIntent(store, label, userId, now, moved !== undefined);
  // Before the window: its open page may answer before open returns.
  if (w !== null && moved !== undefined) watchMoved(store, w, moved);
  tabNav.open(startUrl(label, cfg, w));
}

// ---- what the sign-out page says ---------------------------------------------

/** Set once this browser opened a resource in its own tab: the sign-out
 * page then says their data stays (ADR-0014 §8, §20 D4). Never removed:
 * it stays true of this browser. */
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

// ---- Safari's line over an app's pane ------------------------------------------

/** WebKit: Safari, and every browser on iOS. Display only (ADR-0014 §13). */
export function isWebKit(ua: string = typeof navigator === 'undefined' ? '' : navigator.userAgent): boolean {
  return /AppleWebKit\//.test(ua) && !/(?:Chrome|Chromium|HeadlessChrome|Edg|OPR)\//.test(ua);
}

/** The line dismissed for one app, per user (removed at sign-out with the
 * rest of lem.workspace). */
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
