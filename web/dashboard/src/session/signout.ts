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
 * Sign-out (ADR-0003 §9.4), with two durable markers that are never
 * confused (reviews 1 and 2):
 *
 *   logout pending  written first, bound to the session it was written for
 *                   (`session_id` from /v1/me, never the cookie). Removed on
 *                   204 or 401; on a final 4xx (anything but 408 and 429);
 *                   after MAX_LOGOUT_ATTEMPTS attempts; when this browser has
 *                   no session any more; and when the session is a
 *                   different one (a sign-in since, by any route): a retry
 *                   never ends a newer session. Otherwise the logout is sent
 *                   again on the next load, pageshow, resume or
 *                   visibilitychange, and before a new sign-in.
 *   clear pending   the app origins still to clear. Cleared in the
 *                   background once the dashboard is interactive, at most
 *                   CLEAR_PARALLEL at a time, an origin that failed backing
 *                   off across loads; retried on a signed-out page for as
 *                   long as it stays open, the user told what is left
 *                   (keepClearing); never by logging anyone out.
 *
 * In order: the logout marker; the recorded origins become pending clears,
 * and the kept workspaces (runtime/persist.ts) are removed; POST /auth/logout with keepalive (the session is revoked even if the tab
 * closes 100 ms later, O-15b); only then the broadcast, so every tab removes
 * its frames and releases the lem-frames lock; this tab waits up to 3 s for
 * the exclusive lock; each pending origin is cleared through /__bb/clear.
 */

import { acceptFrameEvent, WireError } from '@lem/runtime/lem-wire.js';
import { forgetWorkspaces } from '@/runtime/persist';
import { appOrigin, FRAMED_KEY, readOrigins, writeOrigins, type OriginEntry } from './origins';

export const SESSION_CHANNEL = 'lem-session';
export const FRAMES_LOCK = 'lem-frames';
export const LOGOUT_KEY = 'lem.logout-pending.v1';
export const CLEAR_KEY = 'lem.clear-pending.v1';
export const BACKOFF_KEY = 'lem.clear-backoff.v1';
/** A logout that never gets a 204, a 401 or a final 4xx is given up after this many attempts. */
export const MAX_LOGOUT_ATTEMPTS = 5;
/** Clear frames at once. */
export const CLEAR_PARALLEL = 2;
const BACKOFF_FIRST_MS = 30_000;
const BACKOFF_MAX_MS = 60 * 60_000;
const RETRY_FIRST_MS = 1000;
const RETRY_MAX_MS = 30_000;
const LOCK_WAIT_MS = 3000;
const CLEAR_WAIT_MS = 5000;

/** What /v1/me says about this browser's session right now. */
export type SessionProbe = { kind: 'session'; id: string | null } | { kind: 'none' } | { kind: 'unknown' };

export interface SignOutDeps {
  storage: Storage;
  /** POST /auth/logout bound to a session (when known); resolves to the
   * status, or null when nothing answered. */
  logout: (session: string | null) => Promise<number | null>;
  /** GET /v1/me, reduced to the session it names. */
  session: () => Promise<SessionProbe>;
  broadcast: () => void;
  teardownLocal: () => void;
  /** Waits (bounded) for every tab to drop its frames (lem-frames). */
  waitForTabs: () => Promise<void>;
  /** Runs a batch of clears only if no tab holds frames, holding lem-frames
   * exclusively meanwhile (default whenNoFrames). */
  whenNoFrames?: (run: () => Promise<void>) => Promise<boolean>;
  clearOrigin: (entry: OriginEntry) => Promise<boolean>;
  now?: () => number;
}

/** How a pending logout ended, if it did. */
export type LogoutOutcome =
  | { kind: 'none' } // nothing was pending
  | { kind: 'done' } // 204, 401, or no session left in this browser
  | { kind: 'pending'; status: number | null } // will be retried
  | { kind: 'other-session' } // a newer sign-in: dropped, nothing sent
  | { kind: 'gave-up'; status: number | null; attempts: number };

interface LogoutMarker {
  at: number;
  session: string | null;
  attempts: number;
}

const same = (a: OriginEntry, b: OriginEntry) => a.user_id === b.user_id && a.core === b.core;
const now = (deps: Pick<SignOutDeps, 'now'>) => (deps.now ?? Date.now)();

function readMarker(storage: Storage): LogoutMarker | null {
  let raw: unknown;
  try {
    const text = storage.getItem(LOGOUT_KEY);
    if (text === null) return null;
    raw = JSON.parse(text);
  } catch {
    raw = null;
  }
  // A marker that cannot be read is still a pending logout, bound to nothing.
  const m = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  return {
    at: typeof m.at === 'number' ? m.at : 0,
    session: typeof m.session === 'string' ? m.session : null,
    attempts: typeof m.attempts === 'number' && m.attempts >= 0 ? m.attempts : 0,
  };
}

const writeMarker = (storage: Storage, m: LogoutMarker) => storage.setItem(LOGOUT_KEY, JSON.stringify(m));

export function pendingClears(storage: Storage): OriginEntry[] {
  return readOrigins(storage, CLEAR_KEY);
}

export function hasPendingLogout(storage: Storage): boolean {
  try {
    return storage.getItem(LOGOUT_KEY) !== null;
  } catch {
    return false;
  }
}

/** The same user opened this origin again: its data is theirs, not pending. */
export function unpend(storage: Storage, entry: OriginEntry): void {
  writeOrigins(
    storage,
    pendingClears(storage).filter((e) => !same(e, entry)),
    CLEAR_KEY,
  );
  setBackoff(storage, entry, null);
}

const finalStatus = (s: number) => s === 204 || s === 401 || (s >= 400 && s < 500 && s !== 408 && s !== 429);

/** One logout attempt for the marker's session (the caller has checked it is current). */
async function attempt(
  deps: Pick<SignOutDeps, 'storage' | 'logout'>,
  m: LogoutMarker,
): Promise<LogoutOutcome> {
  let status: number | null;
  try {
    status = await deps.logout(m.session);
  } catch {
    status = null;
  }
  if (status === 204 || status === 401) {
    deps.storage.removeItem(LOGOUT_KEY);
    return { kind: 'done' };
  }
  // 409: the cookie the request carried names another session (a sign-in
  // since): the CP ended nothing, and the logout is not for it.
  if (status === 409 && m.session !== null) {
    deps.storage.removeItem(LOGOUT_KEY);
    return { kind: 'other-session' };
  }
  const attempts = m.attempts + 1;
  if ((status !== null && finalStatus(status)) || attempts >= MAX_LOGOUT_ATTEMPTS) {
    deps.storage.removeItem(LOGOUT_KEY);
    return { kind: 'gave-up', status, attempts };
  }
  writeMarker(deps.storage, { ...m, attempts });
  return { kind: 'pending', status };
}

/** Retries a pending logout, but only for the session it was written for. */
export async function sendPendingLogout(
  deps: Pick<SignOutDeps, 'storage' | 'logout' | 'session'>,
): Promise<LogoutOutcome> {
  const m = readMarker(deps.storage);
  if (m === null) return { kind: 'none' };
  let probe: SessionProbe;
  try {
    probe = await deps.session();
  } catch {
    probe = { kind: 'unknown' };
  }
  if (probe.kind === 'none') {
    // No session in this browser: there is nothing left to end from here.
    deps.storage.removeItem(LOGOUT_KEY);
    return { kind: 'done' };
  }
  if (probe.kind === 'session' && m.session !== null && probe.id !== null && probe.id !== m.session) {
    deps.storage.removeItem(LOGOUT_KEY);
    return { kind: 'other-session' };
  }
  // The same session, or one the CP does not name (a CP without
  // session_id): the logout is what the user asked for.
  return attempt(deps, m);
}

/** The whole sign-out of the current session. Resolves to how the logout ended. */
export async function signOut(deps: SignOutDeps, sessionId: string | null): Promise<LogoutOutcome> {
  const marker: LogoutMarker = { at: now(deps), session: sessionId, attempts: 0 };
  writeMarker(deps.storage, marker);
  const pending = pendingClears(deps.storage);
  for (const e of readOrigins(deps.storage)) if (!pending.some((p) => same(p, e))) pending.push(e);
  writeOrigins(deps.storage, pending, CLEAR_KEY);
  writeOrigins(deps.storage, []);
  deps.storage.removeItem(FRAMED_KEY);
  // The kept workspace goes with the rest: at once, and again at the end,
  // after any write another tab made before it heard the broadcast.
  forgetWorkspaces(deps.storage);
  const sent = attempt(deps, marker);
  deps.broadcast();
  deps.teardownLocal();
  await deps.waitForTabs();
  await clearPending(deps, { force: true, gate: deps.whenNoFrames ?? whenNoFrames });
  forgetWorkspaces(deps.storage);
  return sent;
}

// ---- clearing, with backoff across loads ----

type Backoff = Record<string, { n: number; next: number }>;
const backoffKey = (e: OriginEntry) => `${e.user_id} ${e.core}`;

function readBackoff(storage: Storage): Backoff {
  try {
    const raw: unknown = JSON.parse(storage.getItem(BACKOFF_KEY) ?? '{}');
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
    const out: Backoff = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const b = v as { n?: unknown; next?: unknown };
      if (typeof b.n === 'number' && typeof b.next === 'number') out[k] = { n: b.n, next: b.next };
    }
    return out;
  } catch {
    return {};
  }
}

function setBackoff(storage: Storage, e: OriginEntry, v: { n: number; next: number } | null): void {
  const key = backoffKey(e);
  const b: Backoff = Object.fromEntries(Object.entries(readBackoff(storage)).filter(([k]) => k !== key));
  if (v !== null) b[key] = v;
  if (Object.keys(b).length === 0) storage.removeItem(BACKOFF_KEY);
  else storage.setItem(BACKOFF_KEY, JSON.stringify(b));
}

/** Clears what is pending (that `only` selects), CLEAR_PARALLEL at a time;
 * skips origins still backing off unless forced. Entries that did not clear
 * stay pending, with a longer wait before the next try on a later load (30 s
 * doubling, at most an hour), unless `backoff` is false. With `gate`, each
 * batch of CLEAR_PARALLEL runs only if the gate lets it (whenNoFrames: no tab
 * holds frames, and lem-frames is held exclusively for that batch alone, so
 * an app open waits for one batch at most); a skipped batch stays pending,
 * untouched. */
export async function clearPending(
  deps: Pick<SignOutDeps, 'storage' | 'clearOrigin' | 'now'>,
  {
    force = false,
    backoff: record = true,
    only,
    gate,
  }: {
    force?: boolean;
    backoff?: boolean;
    only?: (e: OriginEntry) => boolean;
    gate?: (run: () => Promise<void>) => Promise<boolean>;
  } = {},
): Promise<void> {
  const t = now(deps);
  const backoff = readBackoff(deps.storage);
  const due = pendingClears(deps.storage).filter(
    (e) => (only === undefined || only(e)) && (force || (backoff[backoffKey(e)]?.next ?? 0) <= t),
  );
  const one = async (e: OriginEntry) => {
    // Still pending right now? Its user may have opened it again since
    // this pass began (review signout-clear-1, S1): it is theirs then.
    if (!pendingClears(deps.storage).some((p) => same(p, e))) return;
    let ok = false;
    try {
      ok = await deps.clearOrigin(e);
    } catch {
      ok = false;
    }
    if (ok) {
      unpend(deps.storage, e);
    } else if (record) {
      const n = (readBackoff(deps.storage)[backoffKey(e)]?.n ?? 0) + 1;
      setBackoff(deps.storage, e, {
        n,
        next: now(deps) + Math.min(BACKOFF_FIRST_MS * 2 ** (n - 1), BACKOFF_MAX_MS),
      });
    }
  };
  for (let i = 0; i < due.length; i += CLEAR_PARALLEL) {
    const batch = due.slice(i, i + CLEAR_PARALLEL);
    const run = async () => {
      await Promise.all(batch.map(one));
    };
    if (gate === undefined) await run();
    else await gate(run).catch(() => false);
  }
}

/** The background clear a load runs. Another user's entries are cleared
 * whatever the frames: every signed-in tab of this profile is this user's
 * (one cookie), so no tab can be framing them. This user's, and every entry
 * on a signed-out load, only while no tab holds frames (review
 * signout-clear-2, S2). */
export async function clearOnLoad(
  deps: Pick<SignOutDeps, 'storage' | 'clearOrigin' | 'now'>,
  userId: string | null,
  gate: (run: () => Promise<void>) => Promise<boolean> = whenNoFrames,
): Promise<void> {
  if (userId !== null) await clearPending(deps, { only: (e) => e.user_id !== userId });
  await clearPending(deps, { only: userId === null ? undefined : (e) => e.user_id === userId, gate });
}

/** Runs `pass` only if no tab holds frames: the lem-frames lock, taken
 * exclusively without waiting. Resolves to whether it ran. */
export async function whenNoFrames(pass: () => Promise<void>): Promise<boolean> {
  if (!('locks' in navigator)) {
    await pass();
    return true;
  }
  return navigator.locks.request(FRAMES_LOCK, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
    if (lock === null) return false;
    await pass();
    return true;
  });
}

export interface ClearingLoop {
  stop: () => void;
  /** Something became pending (another tab's sign-out): start again if idle. */
  kick: () => void;
}

/**
 * While a signed-out page is open and origins are still pending, it keeps
 * clearing them: after 1 s, then doubling up to 30 s, forced, and without
 * lengthening the across-loads backoff. Each batch is skipped while any tab
 * holds frames (a sign-in elsewhere may be using an origin again). A clear can
 * fail for as long as something outside the clear page holds the origin's data
 * open, which its deleteDatabase cannot release: in Playwright's Firefox
 * build, an app frame removed while its
 * `indexedDB.open` was in flight left a connection that blocked deletion
 * until that tab was closed (a reload did not free it) or, at some point,
 * collected (ADR-0003 §9.4). `onPending` gets the number still pending after
 * each pass.
 */
export function keepClearing(
  deps: Pick<SignOutDeps, 'storage' | 'clearOrigin' | 'now'> & { whenNoFrames?: typeof whenNoFrames },
  onPending: (n: number) => void,
): ClearingLoop {
  const gate = deps.whenNoFrames ?? whenNoFrames;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let wait = RETRY_FIRST_MS;
  const left = () => {
    try {
      return pendingClears(deps.storage).length;
    } catch {
      return 1; // storage unreadable: keep trying, never claim it is done
    }
  };
  const tick = async () => {
    timer = undefined;
    busy = true;
    let n: number;
    try {
      await clearPending(deps, { force: true, backoff: false, gate });
    } catch {
      // One failing pass (storage, locks) must not end the loop.
    } finally {
      busy = false;
      n = left();
    }
    if (stopped) return;
    onPending(n);
    if (n === 0) return;
    wait = Math.min(wait * 2, RETRY_MAX_MS);
    timer = setTimeout(() => void tick(), wait);
  };
  const start = () => {
    wait = RETRY_FIRST_MS;
    timer = setTimeout(() => void tick(), wait);
  };
  if (left() > 0) start();
  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
    kick: () => {
      if (stopped || busy || timer !== undefined || left() === 0) return;
      start();
    },
  };
}

/** Clears recorded origins that `which` selects (another user's, O-16), CLEAR_PARALLEL at a time. */
export async function clearRecorded(
  deps: Pick<SignOutDeps, 'storage' | 'clearOrigin'>,
  which: (e: OriginEntry) => boolean,
): Promise<void> {
  const todo = readOrigins(deps.storage).filter(which);
  let i = 0;
  const worker = async () => {
    while (i < todo.length) {
      const e = todo[i++];
      if (e === undefined) return;
      let ok = false;
      try {
        ok = await deps.clearOrigin(e);
      } catch {
        ok = false;
      }
      if (ok)
        writeOrigins(
          deps.storage,
          readOrigins(deps.storage).filter((x) => !same(x, e)),
        );
    }
  };
  await Promise.all(Array.from({ length: Math.min(CLEAR_PARALLEL, todo.length) }, worker));
}

export interface Resumed {
  /** A logout was pending and this browser is (or was meant to be) signed out. */
  signedOut: boolean;
  outcome: LogoutOutcome;
}

/** On load, pageshow, resume, visibilitychange. Clears are not run here:
 * the caller runs clearPending in the background once D is interactive. */
export async function resumeSignOut(deps: SignOutDeps): Promise<Resumed> {
  const outcome = await sendPendingLogout(deps);
  const signedOut = outcome.kind === 'done' || outcome.kind === 'pending' || outcome.kind === 'gave-up';
  if (signedOut) {
    forgetWorkspaces(deps.storage);
    deps.broadcast();
    deps.teardownLocal();
  }
  return { signedOut, outcome };
}

// ---- the browser's pieces ----

/** The logout request: with keepalive, under the Origin check, bound to the
 * session it is for, so the CP ends nothing if the cookie it leaves with
 * names a newer one (ADR-0003 §9.4). */
export async function sendLogout(session: string | null): Promise<number | null> {
  try {
    const r = await fetch(
      session === null ? '/auth/logout' : `/auth/logout?session=${encodeURIComponent(session)}`,
      {
        method: 'POST',
        keepalive: true,
        credentials: 'same-origin',
        redirect: 'manual',
      },
    );
    return r.status;
  } catch {
    return null;
  }
}

/** Frames /__bb/clear hidden and waits for `cleared` (true) or `clear_failed`
 * (false) from exactly that window and origin; false after 5 s. */
export function clearOriginInFrame(entry: OriginEntry, suffix: string, port: string): Promise<boolean> {
  const origin = appOrigin(entry.core, suffix, port);
  return new Promise((resolve) => {
    const el = document.createElement('iframe');
    el.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    el.setAttribute('aria-hidden', 'true');
    el.className = 'hidden';
    let done = false;
    const end = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      window.removeEventListener('message', onMsg);
      el.remove();
      resolve(ok);
    };
    const onMsg = (e: MessageEvent) => {
      if (el.contentWindow === null) return;
      try {
        const t = acceptFrameEvent(e, { source: el.contentWindow, origin });
        if (t === 'cleared') end(true);
        else if (t === 'clear_failed') end(false);
      } catch (err) {
        if (!(err instanceof WireError)) throw err;
      }
    };
    const timer = setTimeout(() => end(false), CLEAR_WAIT_MS);
    window.addEventListener('message', onMsg);
    el.addEventListener('load', () => el.contentWindow?.postMessage({ v: 1, t: 'clear' }, origin));
    el.src = `${origin}/__bb/clear`;
    document.body.appendChild(el);
  });
}

/** Waits up to 3 s for every tab to release its shared lem-frames lock. */
export async function waitForFrameLocks(): Promise<void> {
  if (!('locks' in navigator)) return;
  await navigator.locks
    .request(FRAMES_LOCK, { mode: 'exclusive', signal: AbortSignal.timeout(LOCK_WAIT_MS) }, async () => {})
    .catch(() => {});
}
