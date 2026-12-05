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

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProblemError } from '@/api/client';
import { share } from '@/test-sharing';
import { sharedBadge, sharingEvents, SharingStore, waitingBadge, type SharingEvent } from './share-store';
import { SHARE_POLL_MS } from './sharing';

const notFound = () =>
  new ProblemError({ type: 'about:blank', title: 'Not found', status: 404, code: 'not_found' });

afterEach(() => vi.useRealTimers());

describe('SharingStore', () => {
  it('sharing off: one request, then none, whatever polls', async () => {
    vi.useFakeTimers();
    const api = { shares: vi.fn(async () => Promise.reject(notFound())), shared: vi.fn() };
    const s = new SharingStore(api);
    await s.refresh('owned');
    expect(s.getSnapshot().state).toBe('off');
    const stop1 = s.poll('owned');
    const stop2 = s.poll('shared');
    await vi.advanceTimersByTimeAsync(SHARE_POLL_MS * 5);
    await s.refresh('shared');
    expect(api.shares).toHaveBeenCalledTimes(1);
    expect(api.shared).not.toHaveBeenCalled();
    stop1();
    stop2();
  });

  it('sharing on: the lists, polled while asked for and not after', async () => {
    vi.useFakeTimers();
    const api = {
      shares: vi.fn(async () => ({ shares: [share()] })),
      shared: vi.fn(async () => ({ shares: [], invitations_total: 0 })),
    };
    const s = new SharingStore(api);
    await s.refresh('owned');
    expect(s.getSnapshot().state).toBe('on');
    expect(s.getSnapshot().owned).toEqual({ state: 'ok', value: [share()] });
    const stop = s.poll('shared');
    await vi.advanceTimersByTimeAsync(SHARE_POLL_MS * 2 + 1);
    expect(api.shared).toHaveBeenCalledTimes(3);
    stop();
    await vi.advanceTimersByTimeAsync(SHARE_POLL_MS * 3);
    expect(api.shared).toHaveBeenCalledTimes(3);
  });

  it('another failure leaves it unknown, and the next read asks again', async () => {
    const api = {
      shares: vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ shares: [] }),
      shared: vi.fn(),
    };
    const s = new SharingStore(api);
    await s.refresh('owned');
    expect(s.getSnapshot().state).toBe('unknown');
    expect(s.getSnapshot().owned.state).toBe('error');
    await s.refresh('owned');
    expect(s.getSnapshot().state).toBe('on');
  });

  it('Shared with me: invitations past those listed are counted', async () => {
    const api = {
      shares: vi.fn(async () => ({ shares: [] })),
      shared: vi.fn(async () => ({ shares: [share(), share({ state: 'active' })], invitations_total: 13 })),
    };
    const s = new SharingStore(api);
    await s.refresh('owned');
    await s.refresh('shared');
    expect(s.getSnapshot().sharedMore).toBe(12);
  });

  it('Shared with me is read only once sharing is known to be on', async () => {
    const api = {
      shares: vi.fn(async () => ({ shares: [] })),
      shared: vi.fn(async () => ({ shares: [share({ state: 'active' })], invitations_total: 0 })),
    };
    const s = new SharingStore(api);
    await s.refresh('shared');
    expect(api.shares).toHaveBeenCalledTimes(1);
    expect(api.shared).not.toHaveBeenCalled();
    await s.refresh('shared');
    expect(s.getSnapshot().shared.state).toBe('ok');
  });

  it('what changed for the user: accepted (owner); invited and given (Shared with me)', () => {
    const inv = share({ state: 'invited' });
    const acc = { ...inv, state: 'accepted' as const, grantee_id: 'u_2' };
    expect(sharingEvents('owned', [inv], [acc]).map((e) => e.kind)).toEqual(['accepted']);
    expect(sharingEvents('owned', [acc], [acc])).toEqual([]);
    expect(sharingEvents('shared', [], [inv]).map((e) => e.kind)).toEqual(['invited']);
    expect(sharingEvents('shared', [acc], [{ ...acc, state: 'active' }]).map((e) => e.kind)).toEqual([
      'given',
    ]);
    // A share first seen active is not news (it was there before this page).
    expect(sharingEvents('shared', [], [{ ...acc, state: 'active' }])).toEqual([]);
  });

  it('events come from a list read again, not from the first read', async () => {
    const inv = share({ state: 'invited' });
    const api = {
      shares: vi.fn(async () => ({ shares: [inv] })),
      shared: vi.fn(async () => ({ shares: [], invitations_total: 0 })),
    };
    const s = new SharingStore(api);
    const seen: SharingEvent[] = [];
    s.onEvent((e) => seen.push(e));
    await s.refresh('owned');
    api.shares.mockImplementation(async () => ({ shares: [{ ...inv, state: 'accepted' as const }] }));
    await s.refresh('owned');
    expect(seen.map((e) => e.kind)).toEqual(['accepted']);
    expect(waitingBadge(s.getSnapshot())).toBe(1);
  });

  it('the Shared with me count: open invitations, and shares given since the user last looked', async () => {
    const storage = new Map<string, string>();
    const kept = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
    };
    const given = share({ state: 'active', lifetime: 3600, not_after: Date.now() + 3600_000 - 1000 });
    const api = {
      shares: vi.fn(async () => ({ shares: [] })),
      shared: vi.fn(async () => ({ shares: [share({ state: 'invited' }), given], invitations_total: 3 })),
    };
    const s = new SharingStore(api, { storage: kept, key: 'seen' });
    await s.refresh('owned');
    await s.refresh('shared');
    // 3 invitations (1 listed, 2 more) and 1 share given.
    expect(sharedBadge(s.getSnapshot())).toBe(4);
    s.markSeen();
    expect(sharedBadge(s.getSnapshot())).toBe(3);
    // Kept across pages.
    const again = new SharingStore(api, { storage: kept, key: 'seen' });
    await again.refresh('owned');
    await again.refresh('shared');
    expect(sharedBadge(again.getSnapshot())).toBe(3);
  });

  it('a hidden page reads nothing; shown again, the polled lists are read at once', async () => {
    vi.useFakeTimers();
    let visibility: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    try {
      const api = {
        shares: vi.fn(async () => ({ shares: [] })),
        shared: vi.fn(async () => ({ shares: [], invitations_total: 0 })),
      };
      const s = new SharingStore(api);
      await s.refresh('owned');
      const stop = s.poll('owned');
      await vi.advanceTimersByTimeAsync(0);
      visibility = 'hidden';
      const before = api.shares.mock.calls.length;
      await vi.advanceTimersByTimeAsync(SHARE_POLL_MS * 5);
      expect(api.shares.mock.calls.length).toBe(before);
      visibility = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
      expect(api.shares.mock.calls.length).toBe(before + 1);
      stop();
      s.close();
    } finally {
      Reflect.deleteProperty(document, 'visibilityState');
    }
  });

  it('off, as GET /v1/me says: nothing is ever asked', async () => {
    vi.useFakeTimers();
    const api = { shares: vi.fn(), shared: vi.fn() };
    const s = new SharingStore(api, { storage: null, key: '', on: false });
    expect(s.getSnapshot().state).toBe('off');
    const stop = s.poll('owned');
    await s.refresh('shared');
    await vi.advanceTimersByTimeAsync(SHARE_POLL_MS * 3);
    expect(api.shares).not.toHaveBeenCalled();
    expect(api.shared).not.toHaveBeenCalled();
    stop();
  });

  it('on, as GET /v1/me says: no probe; Shared with me is read first if asked first', async () => {
    const api = {
      shares: vi.fn(async () => ({ shares: [] })),
      shared: vi.fn(async () => ({ shares: [share({ state: 'active' })], invitations_total: 0 })),
    };
    const s = new SharingStore(api, { storage: null, key: '', on: true });
    expect(s.getSnapshot().state).toBe('on');
    await s.refresh('shared');
    expect(api.shared).toHaveBeenCalledTimes(1);
    expect(api.shares).not.toHaveBeenCalled();
    expect(s.getSnapshot().shared.state).toBe('ok');
  });
});
