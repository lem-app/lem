// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DB_NAME } from '@/device/store';
import { signOut, type SignOutDeps } from './signout';

afterEach(() => {
  vi.unstubAllGlobals();
});

// Signing out ends the session; this browser stays linked: its key, roster and pins stay.
describe('sign-out and this browser’s key', () => {
  it('signing out opens, clears and deletes no database of this origin', async () => {
    const touched: string[] = [];
    vi.stubGlobal('indexedDB', {
      open: (name: string) => {
        touched.push(`open ${name}`);
        throw new Error('not here');
      },
      deleteDatabase: (name: string) => {
        touched.push(`delete ${name}`);
        throw new Error('not here');
      },
      databases: async () => {
        touched.push('list');
        return [{ name: DB_NAME, version: 1 }];
      },
    });
    const deps: SignOutDeps = {
      storage: localStorage,
      logout: async () => 204,
      session: async () => ({ kind: 'none' }),
      broadcast: () => {},
      teardownLocal: () => {},
      waitForTabs: async () => {},
      whenNoFrames: async (run) => {
        await run();
        return true;
      },
      clearOrigin: async () => true,
    };
    await signOut(deps, null);
    expect(touched).toEqual([]);
  });
});
