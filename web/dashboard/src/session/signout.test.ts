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

// ADR-0003 §9.4 ordering: marker, then the keepalive logout, and only then
// broadcast, local teardown, the lock wait and clearing; the marker stays
// while anything is left; a later load finishes it.

import { beforeEach, describe, expect, it } from 'vitest';
import { MARKER_KEY, ORIGINS_KEY, readOrigins, recordOrigin, type OriginEntry } from './origins';
import { clearEntries, finishPendingSignOut, hasPendingSignOut, signOut, type SignOutDeps } from './signout';

const A = 'a'.repeat(20);
const B = 'b'.repeat(20);

function deps(log: string[], clearable: (e: OriginEntry) => boolean = () => true): SignOutDeps {
  return {
    storage: localStorage,
    logout: () => {
      log.push(`logout(marker=${localStorage.getItem(MARKER_KEY) !== null})`);
      return Promise.resolve();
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
  it('writes the marker, logs out first, then tears down, waits, clears, and removes the marker', async () => {
    recordOrigin(localStorage, { user_id: 'u1', core: A });
    recordOrigin(localStorage, { user_id: 'u1', core: B });
    const log: string[] = [];
    await signOut(deps(log));
    expect(log).toEqual(['logout(marker=true)', 'broadcast', 'teardown', 'locks', 'clear:a', 'clear:b']);
    expect(readOrigins(localStorage)).toEqual([]);
    expect(hasPendingSignOut(localStorage)).toBe(false);
  });

  it('the logout is sent before anything is awaited (a tab closed at 100 ms has still revoked)', () => {
    const log: string[] = [];
    void signOut(deps(log));
    expect(log[0]).toBe('logout(marker=true)');
  });

  it('an origin that did not clear stays pending, and so does the marker', async () => {
    recordOrigin(localStorage, { user_id: 'u1', core: A });
    recordOrigin(localStorage, { user_id: 'u1', core: B });
    await signOut(deps([], (e) => e.core === A));
    expect(readOrigins(localStorage)).toEqual([{ user_id: 'u1', core: B }]);
    expect(hasPendingSignOut(localStorage)).toBe(true);
    // The next load finishes it, re-sending the logout.
    const log: string[] = [];
    expect(await finishPendingSignOut(deps(log))).toBe(true);
    expect(log).toEqual(['logout(marker=true)', 'broadcast', 'teardown', 'locks', 'clear:b']);
    expect(hasPendingSignOut(localStorage)).toBe(false);
    expect(localStorage.getItem(ORIGINS_KEY)).toBeNull();
  });

  it('nothing pending: a load does nothing', async () => {
    const log: string[] = [];
    expect(await finishPendingSignOut(deps(log))).toBe(false);
    expect(log).toEqual([]);
  });

  it('another user: only their entries are cleared (O-16)', async () => {
    recordOrigin(localStorage, { user_id: 'u1', core: A });
    recordOrigin(localStorage, { user_id: 'u2', core: B });
    const log: string[] = [];
    await clearEntries(deps(log), (e) => e.user_id !== 'u2');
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
