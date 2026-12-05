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
import { SharingStore } from './share-store';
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
      shared: vi.fn(async () => ({ shares: [] })),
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
      shared: vi.fn(async () => ({ shares: [share({ state: 'active' })] })),
    };
    const s = new SharingStore(api);
    await s.refresh('shared');
    expect(api.shares).toHaveBeenCalledTimes(1);
    expect(api.shared).not.toHaveBeenCalled();
    await s.refresh('shared');
    expect(s.getSnapshot().shared.state).toBe('ok');
  });
});
