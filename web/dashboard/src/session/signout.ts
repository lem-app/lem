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
 * Sign-out (ADR-0003 §9.4), in this order:
 *
 *   1. write the durable pending marker;
 *   2. POST /auth/logout with keepalive -- the session is revoked even if
 *      the tab closes 100 ms later (O-15b);
 *   3. only then: broadcast signout, so every tab removes its frames (which
 *      closes their PCs and stops app script) and releases the shared
 *      lem-frames lock; this tab waits up to 3 s for the exclusive lock;
 *   4. clear every recorded app origin through its /__bb/clear page;
 *   5. remove the marker once nothing is left pending.
 *
 * A later load, pageshow, resume or visibilitychange that finds the marker
 * re-sends the logout (idempotent) and finishes 3-5. Clearing needs no
 * session.
 */

import { acceptFrameEvent, WireError } from '@lem/runtime/lem-wire.js';
import { MARKER_KEY, appOrigin, readOrigins, writeOrigins, type OriginEntry } from './origins';

export const SESSION_CHANNEL = 'lem-session';
export const FRAMES_LOCK = 'lem-frames';
const LOCK_WAIT_MS = 3000;
const CLEAR_WAIT_MS = 5000;

export interface SignOutDeps {
  storage: Storage;
  logout: () => Promise<unknown>;
  broadcast: () => void;
  teardownLocal: () => void;
  waitForTabs: () => Promise<void>;
  clearOrigin: (entry: OriginEntry) => Promise<boolean>;
  now?: () => number;
}

export function hasPendingSignOut(storage: Storage): boolean {
  try {
    return storage.getItem(MARKER_KEY) !== null;
  } catch {
    return false;
  }
}

/** Steps 1-5. Resolves when this tab has done what it could. */
export async function signOut(deps: SignOutDeps): Promise<void> {
  deps.storage.setItem(MARKER_KEY, JSON.stringify({ at: (deps.now ?? Date.now)() }));
  const sent = deps.logout();
  await finish(deps);
  await sent.catch(() => {});
}

/** For a load or a resumed tab that finds the marker. */
export async function finishPendingSignOut(deps: SignOutDeps): Promise<boolean> {
  if (!hasPendingSignOut(deps.storage)) return false;
  const sent = deps.logout();
  await finish(deps);
  await sent.catch(() => {});
  return true;
}

async function finish(deps: SignOutDeps): Promise<void> {
  deps.broadcast();
  deps.teardownLocal();
  await deps.waitForTabs();
  await clearEntries(deps, () => true);
  if (readOrigins(deps.storage).length === 0) deps.storage.removeItem(MARKER_KEY);
}

/** Clears the entries `which` selects; entries that did not clear stay. */
export async function clearEntries(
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
        readOrigins(deps.storage).filter((x) => !(x.user_id === e.user_id && x.core === e.core)),
      );
  }
}

// ---- the browser's pieces ----

/** The logout request: first, with keepalive, under the Origin check. */
export function sendLogout(): Promise<Response> {
  return fetch('/auth/logout', {
    method: 'POST',
    keepalive: true,
    credentials: 'same-origin',
    redirect: 'manual',
  });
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
