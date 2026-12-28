// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The logout marker is bound to the session it was written for (session_id from /v1/me, never the
// cookie), so a retry never ends a newer session.
// Order: the marker, origins to pending, POST /auth/logout with keepalive, and only then the
// broadcast,
// so every tab drops its frames and releases lem-frames before origins are cleared.

import { acceptFrameEvent, WireError } from '@lem/runtime/lem-wire.js';
import { forgetAccounts } from '@/machine/names-store';
import { forgetPasses } from '@/lock/store';
import { forgetNotifications } from '@/runtime/notify';
import { forgetPush } from '@/runtime/push';
import { forgetWorkspaces } from '@/runtime/persist';
import { clearUntrusted } from './lock-left';
import {
  appOrigin,
  BACKOFF_KEY,
  CLEAR_KEY,
  LOGOUT_KEY,
  pendingClears,
  writeOrigins,
  type OriginEntry,
} from './origins';
import { forgetBrowser, markUntrusted, pendOrigins, untrustedUser } from './untrusted';

export const SESSION_CHANNEL = 'lem-session';
export const FRAMES_LOCK = 'lem-frames';
export const MAX_LOGOUT_ATTEMPTS = 5;
export const CLEAR_PARALLEL = 2;
const BACKOFF_FIRST_MS = 30_000;
const BACKOFF_MAX_MS = 60 * 60_000;
const RETRY_FIRST_MS = 1000;
const RETRY_MAX_MS = 30_000;
const LOCK_WAIT_MS = 3000;
const CLEAR_WAIT_MS = 5000;

export type SessionProbe = { kind: 'session'; id: string | null } | { kind: 'none' } | { kind: 'unknown' };

export interface SignOutDeps {
  storage: Storage;
  logout: (session: string | null) => Promise<number | null>;
  session: () => Promise<SessionProbe>;
  broadcast: () => void;
  teardownLocal: () => void;
  waitForTabs: () => Promise<void>;
  whenNoFrames?: (run: () => Promise<void>) => Promise<boolean>;
  clearOrigin: (entry: OriginEntry) => Promise<boolean>;
  now?: () => number;
}

export type LogoutOutcome =
  | { kind: 'none' }
  | { kind: 'done' }
  | { kind: 'pending'; status: number | null }
  | { kind: 'other-session' }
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

export function hasPendingLogout(storage: Storage): boolean {
  try {
    return storage.getItem(LOGOUT_KEY) !== null;
  } catch {
    return false;
  }
}

export function unpend(storage: Storage, entry: OriginEntry): void {
  writeOrigins(
    storage,
    pendingClears(storage).filter((e) => !same(e, entry)),
    CLEAR_KEY,
  );
  setBackoff(storage, entry, null);
}

const finalStatus = (s: number) => s === 204 || s === 401 || (s >= 400 && s < 500 && s !== 408 && s !== 429);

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
  // 409: the cookie names another session (a sign-in since): the CP ended nothing, and the logout
  // is not for it.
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
    deps.storage.removeItem(LOGOUT_KEY);
    return { kind: 'done' };
  }
  if (probe.kind === 'session' && m.session !== null && probe.id !== null && probe.id !== m.session) {
    deps.storage.removeItem(LOGOUT_KEY);
    return { kind: 'other-session' };
  }
  // A CP without session_id: the logout is what the user asked for.
  return attempt(deps, m);
}

// In a browser that is not trusted everything goes, and otherwise what is the account's.
export function forgetHere(storage: Storage): void {
  if (untrustedUser(storage) === null) forgetWorkspaces(storage);
  else forgetBrowser(storage);
}

// A session that ended by itself in a browser that is not trusted: found out by the page, or by the
// next one to load.
export function forgetEnded(storage: Storage): void {
  if (untrustedUser(storage) === null) return;
  pendOrigins(storage);
  forgetPasses().catch(() => {});
  forgetBrowser(storage);
}

export async function signOut(deps: SignOutDeps, sessionId: string | null): Promise<LogoutOutcome> {
  const marker: LogoutMarker = { at: now(deps), session: sessionId, attempts: 0 };
  writeMarker(deps.storage, marker);
  pendOrigins(deps.storage);
  const untrusted = untrustedUser(deps.storage);
  // Again at the end too: another tab may write before it hears the broadcast.
  forgetHere(deps.storage);
  if (untrusted !== null) markUntrusted(deps.storage, untrusted);
  forgetNotifications();
  // While the frames are still there to tell the machines through.
  forgetPush();
  // Counted before anything is awaited: from here on no page takes the pass for good, even should
  // deleting it fail or never end.
  forgetPasses().catch(() => {});
  const sent = attempt(deps, marker);
  deps.broadcast();
  deps.teardownLocal();
  const forgotten = forgetAccounts();
  await deps.waitForTabs();
  await clearPending(deps, { force: true, gate: deps.whenNoFrames ?? whenNoFrames });
  forgetHere(deps.storage);
  await forgotten;
  await forgetAccounts();
  forgetPasses().catch(() => {});
  await clearUntrusted(null);
  return sent;
}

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

// With `gate`, lem-frames is held exclusively for one batch alone, so an app open waits for one
// batch at most.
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
    // Its user may have opened it again since this pass began: it is theirs then.
    if (!pendingClears(deps.storage).some((p) => same(p, e))) return;
    let ok: boolean;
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

const notOf = (userId: string) => (e: OriginEntry) => e.user_id !== userId;

// What another user's apps left in this profile goes before this user is let in, whatever an earlier
// try put off, and whatever the frames: every signed-in tab of this profile is this user's (one
// cookie), so none can be framing them.
export async function clearOthers(
  deps: Pick<SignOutDeps, 'storage' | 'clearOrigin' | 'now'>,
  userId: string,
): Promise<void> {
  const only = notOf(userId);
  pendOrigins(deps.storage, only);
  await clearPending(deps, { force: true, backoff: false, only });
}

// What could not be cleared then is tried again for as long as this user's page is there.
export function keepClearingOthers(
  deps: Pick<SignOutDeps, 'storage' | 'clearOrigin' | 'now'>,
  userId: string,
  ended: AbortSignal,
): void {
  const whatever = async (pass: () => Promise<void>) => {
    await pass();
    return true;
  };
  const { stop } = keepClearing({ ...deps, whenNoFrames: whatever }, () => {}, notOf(userId));
  if (ended.aborted) stop();
  else ended.addEventListener('abort', stop, { once: true });
}

export async function clearOnLoad(
  deps: Pick<SignOutDeps, 'storage' | 'clearOrigin' | 'now'>,
  userId: string | null,
  gate: (run: () => Promise<void>) => Promise<boolean> = whenNoFrames,
): Promise<void> {
  await clearPending(deps, { only: userId === null ? undefined : (e) => e.user_id === userId, gate });
}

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
  kick: () => void;
}

// Each batch is skipped while any tab holds frames. A clear can keep failing while something
// outside the clear page holds the origin's data open:
// in Firefox, an app frame removed mid indexedDB.open blocked deleteDatabase until its tab closed.
export function keepClearing(
  deps: Pick<SignOutDeps, 'storage' | 'clearOrigin' | 'now'> & { whenNoFrames?: typeof whenNoFrames },
  onPending: (n: number) => void,
  only: (e: OriginEntry) => boolean = () => true,
): ClearingLoop {
  const gate = deps.whenNoFrames ?? whenNoFrames;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let wait = RETRY_FIRST_MS;
  const left = () => {
    try {
      return pendingClears(deps.storage).filter(only).length;
    } catch {
      return 1; // storage unreadable: never claim it is done
    }
  };
  const tick = async () => {
    timer = undefined;
    busy = true;
    let n: number;
    try {
      await clearPending(deps, { force: true, backoff: false, only, gate });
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

export interface Resumed {
  signedOut: boolean;
  outcome: LogoutOutcome;
}

export async function resumeSignOut(deps: SignOutDeps): Promise<Resumed> {
  const outcome = await sendPendingLogout(deps);
  const signedOut = outcome.kind === 'done' || outcome.kind === 'pending' || outcome.kind === 'gave-up';
  if (signedOut) {
    forgetHere(deps.storage);
    forgetNotifications();
    forgetPasses().catch(() => {});
    deps.broadcast();
    deps.teardownLocal();
    await forgetAccounts();
    await clearUntrusted(null);
  }
  return { signedOut, outcome };
}

// Bound to its session, so the CP ends nothing if the cookie names a newer one; keepalive outlives
// the tab.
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

// Only `cleared` or `clear_failed` from exactly that window and origin count.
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

export async function waitForFrameLocks(): Promise<void> {
  if (!('locks' in navigator)) return;
  await navigator.locks
    .request(FRAMES_LOCK, { mode: 'exclusive', signal: AbortSignal.timeout(LOCK_WAIT_MS) }, async () => {})
    .catch(() => {});
}
