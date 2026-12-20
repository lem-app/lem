// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { signOut, type SignOutDeps } from './signout';

const log: string[] = [];
vi.mock('@/runtime/push', () => ({ forgetPush: () => void log.push('push') }));

beforeEach(() => {
  localStorage.clear();
  log.length = 0;
});

describe('sign-out and push', () => {
  // The machines are told through the terminals' frames: so before those are taken down.
  it('ends this browser’s push subscription while the frames are still there', async () => {
    const deps: SignOutDeps = {
      storage: localStorage,
      logout: () => Promise.resolve(204),
      session: () => Promise.resolve({ kind: 'session', id: 's1' }),
      broadcast: () => void log.push('broadcast'),
      teardownLocal: () => void log.push('teardown'),
      waitForTabs: () => Promise.resolve(),
      clearOrigin: () => Promise.resolve(true),
      now: () => 1_000_000,
    };
    await signOut(deps, 's1');
    expect(log).toEqual(['push', 'broadcast', 'teardown']);
  });
});
