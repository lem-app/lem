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

// ADR-0003 §9.4 with review 1's B2: two markers. The logout goes first and
// its marker stays until a 204 or 401; pending clears are retried without
// logging anyone out.

import { beforeEach, describe, expect, it } from 'vitest';
import { ORIGINS_KEY, readOrigins, recordOrigin, type OriginEntry } from './origins';
import {
  CLEAR_KEY,
  LOGOUT_KEY,
  clearRecorded,
  hasPendingLogout,
  pendingClears,
  resumeSignOut,
  signOut,
  unpend,
  type SignOutDeps,
} from './signout';

const A = 'a'.repeat(20);
const B = 'b'.repeat(20);

interface Opts {
  status?: number | null;
  clearable?: (e: OriginEntry) => boolean;
}

function deps(log: string[], { status = 204, clearable = () => true }: Opts = {}): SignOutDeps {
  return {
    storage: localStorage,
    logout: () => {
      log.push(`logout(marker=${localStorage.getItem(LOGOUT_KEY) !== null})`);
      return Promise.resolve(status);
    },
    broadcast: () => log.push('broadcast'),
    teardownLocal: () => log.push('teardown'),
    waitForTabs: async () => {
      log.push('locks');
    },
    clearOrigin: async (e) => {
      log.push(`clear:${e.core[0]}`);
      return clearable(e);
    },
  };
}

beforeEach(() => localStorage.clear());

describe('sign-out', () => {
  it('marker first, logout first, then teardown, the lock wait and clearing; both markers gone', async () => {
    recordOrigin(localStorage, { user_id: 'u1', core: A });
    recordOrigin(localStorage, { user_id: 'u1', core: B });
    const log: string[] = [];
    expect(await signOut(deps(log))).toBe(true);
    expect(log).toEqual(['logout(marker=true)', 'broadcast', 'teardown', 'locks', 'clear:a', 'clear:b']);
    expect(hasPendingLogout(localStorage)).toBe(false);
    expect(pendingClears(localStorage)).toEqual([]);
    expect(localStorage.getItem(ORIGINS_KEY)).toBeNull();
  });

  it('the logout is sent before anything is awaited (a tab closed at 100 ms has still revoked)', () => {
    const log: string[] = [];
    void signOut(deps(log));
    expect(log[0]).toBe('logout(marker=true)');
  });

  it('a failed logout keeps its marker, and the next load sends it again', async () => {
    const log: string[] = [];
    expect(await signOut(deps(log, { status: 503 }))).toBe(false);
    expect(hasPendingLogout(localStorage), '[secure] a failed logout was forgotten').toBe(true);
    const again: string[] = [];
    const r = await resumeSignOut(deps(again, { status: null }));
    expect(r).toEqual({ wasLoggingOut: true, stillPending: true });
    expect(hasPendingLogout(localStorage)).toBe(true);
    const third: string[] = [];
    expect(await resumeSignOut(deps(third, { status: 204 }))).toEqual({
      wasLoggingOut: true,
      stillPending: false,
    });
    expect(third[0]).toBe('logout(marker=true)');
    expect(hasPendingLogout(localStorage)).toBe(false);
  });

  it('401 means the session is already gone: the marker goes', async () => {
    await signOut(deps([], { status: 401 }));
    expect(hasPendingLogout(localStorage)).toBe(false);
  });

  it('a failed clear stays pending and is retried on load without logging anyone out', async () => {
    recordOrigin(localStorage, { user_id: 'u1', core: A });
    recordOrigin(localStorage, { user_id: 'u1', core: B });
    await signOut(deps([], { clearable: (e) => e.core === A }));
    expect(hasPendingLogout(localStorage)).toBe(false);
    expect(pendingClears(localStorage)).toEqual([{ user_id: 'u1', core: B }]);
    // A later load, signed in again: the clear is retried, no logout is sent.
    const log: string[] = [];
    const r = await resumeSignOut(deps(log));
    expect(r.wasLoggingOut, '[secure] a pending clear logged the new session out').toBe(false);
    expect(log).toEqual(['clear:b']);
    expect(localStorage.getItem(CLEAR_KEY)).toBeNull();
  });

  it('the same user opening a pending origin again takes it off the list', async () => {
    recordOrigin(localStorage, { user_id: 'u1', core: A });
    await signOut(deps([], { clearable: () => false }));
    expect(pendingClears(localStorage).length).toBe(1);
    unpend(localStorage, { user_id: 'u1', core: A });
    expect(pendingClears(localStorage)).toEqual([]);
  });

  it('nothing pending: a load does nothing', async () => {
    const log: string[] = [];
    expect(await resumeSignOut(deps(log))).toEqual({ wasLoggingOut: false, stillPending: false });
    expect(log).toEqual([]);
  });

  it('another user: only their recorded origins are cleared (O-16)', async () => {
    recordOrigin(localStorage, { user_id: 'u1', core: A });
    recordOrigin(localStorage, { user_id: 'u2', core: B });
    const log: string[] = [];
    await clearRecorded(deps(log), (e) => e.user_id !== 'u2');
    expect(log).toEqual(['clear:a']);
    expect(readOrigins(localStorage)).toEqual([{ user_id: 'u2', core: B }]);
  });

  it('a corrupt bookkeeping entry is ignored, never trusted', () => {
    localStorage.setItem(
      ORIGINS_KEY,
      JSON.stringify([{ user_id: 'u', core: 'NOT-A-CORE' }, 5, null, { user_id: 'u', core: A }]),
    );
    expect(readOrigins(localStorage)).toEqual([{ user_id: 'u', core: A }]);
  });
});
