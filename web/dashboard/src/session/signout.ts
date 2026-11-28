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
 * confused (review 1, B2):
 *
 *   logout pending  written first; removed only when POST /auth/logout
 *                   answers 204, or 401 (the session was already gone).
 *                   Anything else (5xx, no network) leaves it, and the
 *                   logout is sent again on the next load, pageshow,
 *                   resume or visibilitychange, and before a new sign-in.
 *   clear pending   the app origins still to clear. Retried on later loads
 *                   too, but never by logging anyone out: clearing needs no
 *                   session, so a failed clear cannot touch a session that
 *                   started after it.
 *
 * In order: the logout marker; the recorded origins become pending clears;
 * POST /auth/logout with keepalive (the session is revoked even if the tab
 * closes 100 ms later, O-15b); only then the broadcast, so every tab removes
 * its frames and releases the lem-frames lock; this tab waits up to 3 s for
 * the exclusive lock; each pending origin is cleared through /__bb/clear.
 */

import { acceptFrameEvent, WireError } from '@lem/runtime/lem-wire.js';
import { appOrigin, readOrigins, writeOrigins, type OriginEntry } from './origins';

export const SESSION_CHANNEL = 'lem-session';
export const FRAMES_LOCK = 'lem-frames';
export const LOGOUT_KEY = 'lem.logout-pending.v1';
export const CLEAR_KEY = 'lem.clear-pending.v1';
const LOCK_WAIT_MS = 3000;
const CLEAR_WAIT_MS = 5000;

export interface SignOutDeps {
  storage: Storage;
  /** POST /auth/logout; resolves to the status, or null when nothing answered. */
  logout: () => Promise<number | null>;
  broadcast: () => void;
  teardownLocal: () => void;
  waitForTabs: () => Promise<void>;
  clearOrigin: (entry: OriginEntry) => Promise<boolean>;
  now?: () => number;
}

const same = (a: OriginEntry, b: OriginEntry) => a.user_id === b.user_id && a.core === b.core;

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
}

/** Sends the logout; removes the marker only on 204 or 401. True if it is gone. */
export async function sendPendingLogout(deps: Pick<SignOutDeps, 'storage' | 'logout'>): Promise<boolean> {
  let status: number | null = null;
  try {
    status = await deps.logout();
  } catch {
    status = null;
  }
  if (status === 204 || status === 401) {
    deps.storage.removeItem(LOGOUT_KEY);
    return true;
  }
  return false;
}

/** The whole sign-out. Resolves to whether the logout is confirmed. */
export async function signOut(deps: SignOutDeps): Promise<boolean> {
  deps.storage.setItem(LOGOUT_KEY, JSON.stringify({ at: (deps.now ?? Date.now)() }));
  const pending = pendingClears(deps.storage);
  for (const e of readOrigins(deps.storage)) if (!pending.some((p) => same(p, e))) pending.push(e);
  writeOrigins(deps.storage, pending, CLEAR_KEY);
  writeOrigins(deps.storage, []);
  const sent = sendPendingLogout(deps);
  deps.broadcast();
  deps.teardownLocal();
  await deps.waitForTabs();
  await clearPending(deps);
  return sent;
}

/** Clears what is pending; entries that did not clear stay pending. */
export async function clearPending(deps: Pick<SignOutDeps, 'storage' | 'clearOrigin'>): Promise<void> {
  for (const e of pendingClears(deps.storage)) {
    let ok = false;
    try {
      ok = await deps.clearOrigin(e);
    } catch {
      ok = false;
    }
    if (ok) unpend(deps.storage, e);
  }
}

/** Clears recorded origins that `which` selects (another user's, O-16). */
export async function clearRecorded(
  deps: Pick<SignOutDeps, 'storage' | 'clearOrigin'>,
  which: (e: OriginEntry) => boolean,
): Promise<void> {
  for (const e of readOrigins(deps.storage).filter(which)) {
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
}

export interface Resumed {
  /** A logout was pending: this load must show the signed-out state. */
  wasLoggingOut: boolean;
  /** It is still pending (nothing confirmed it). */
  stillPending: boolean;
}

/** On load, pageshow, resume, visibilitychange. */
export async function resumeSignOut(deps: SignOutDeps): Promise<Resumed> {
  const wasLoggingOut = hasPendingLogout(deps.storage);
  let stillPending = false;
  if (wasLoggingOut) {
    stillPending = !(await sendPendingLogout(deps));
    deps.broadcast();
    deps.teardownLocal();
  }
  await clearPending(deps);
  return { wasLoggingOut, stillPending };
}

// ---- the browser's pieces ----

/** The logout request: with keepalive, under the Origin check. */
export async function sendLogout(): Promise<number | null> {
  try {
    const r = await fetch('/auth/logout', {
      method: 'POST',
      keepalive: true,
      credentials: 'same-origin',
      redirect: 'manual',
    });
    return r.status;
  } catch {
    return null;
  }
}

/** Frames /__bb/clear hidden and waits for `cleared` from exactly that window and origin. */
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
        if (acceptFrameEvent(e, { source: el.contentWindow, origin }) === 'cleared') end(true);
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
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, LOCK_WAIT_MS);
    navigator.locks
      .request(FRAMES_LOCK, { mode: 'exclusive', signal: AbortSignal.timeout(LOCK_WAIT_MS) }, async () => {
        clearTimeout(timer);
        resolve();
      })
      .catch(() => resolve());
  });
}
