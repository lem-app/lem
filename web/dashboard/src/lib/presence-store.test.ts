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
import type { PresenceResponse } from '@/api/types';
import { PRESENCE_SLOW_MS, PresenceStore, type PresenceChange } from './presence-store';
import { PRESENCE_POLL_MS } from './sharing';

const TRM = 'trm_1';
const empty: PresenceResponse = { online: true, attached_by: [] };
const bob: PresenceResponse = {
  online: true,
  attached_by: [{ resource: TRM, user_id: 'u_2', mode: 'control', name: 'Bob' }],
};

let visibility: DocumentVisibilityState = 'visible';
Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
const setVisibility = (v: DocumentVisibilityState) => {
  visibility = v;
  document.dispatchEvent(new Event('visibilitychange'));
};

afterEach(() => {
  vi.useRealTimers();
  visibility = 'visible';
});

function store(answers: PresenceResponse[]) {
  let n = 0;
  const api = {
    machinePresence: vi.fn(async () => answers[Math.min(n++, answers.length - 1)] ?? empty),
    sharedPresence: vi.fn(async () => empty),
  };
  return { api, s: new PresenceStore(api, 'u_1') };
}

const src = { kind: 'machine', machineId: 'm_1' } as const;

describe('PresenceStore', () => {
  it('fast while shown, slow while open but not shown, not at all while the page is hidden', async () => {
    vi.useFakeTimers();
    const { api, s } = store([empty]);
    const stop = s.watch(src, TRM, false);
    await vi.advanceTimersByTimeAsync(0);
    expect(api.machinePresence).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(PRESENCE_POLL_MS * 3);
    expect(api.machinePresence).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(PRESENCE_SLOW_MS);
    expect(api.machinePresence).toHaveBeenCalledTimes(2);
    // Shown: fast.
    const stopFast = s.watch(src, TRM, true);
    await vi.advanceTimersByTimeAsync(0);
    const at = api.machinePresence.mock.calls.length;
    await vi.advanceTimersByTimeAsync(PRESENCE_POLL_MS * 3);
    expect(api.machinePresence.mock.calls.length - at).toBe(3);
    // Hidden: nothing; shown again: read at once.
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(PRESENCE_POLL_MS);
    const hidden = api.machinePresence.mock.calls.length;
    await vi.advanceTimersByTimeAsync(PRESENCE_SLOW_MS * 4);
    expect(api.machinePresence.mock.calls.length).toBe(hidden);
    setVisibility('visible');
    await vi.advanceTimersByTimeAsync(0);
    expect(api.machinePresence.mock.calls.length).toBe(hidden + 1);
    stopFast();
    stop();
    await vi.advanceTimersByTimeAsync(PRESENCE_SLOW_MS * 2);
    expect(api.machinePresence.mock.calls.length).toBe(hidden + 1);
    s.close();
  });

  it('one read per machine for all its watched terminals; the user left out', async () => {
    vi.useFakeTimers();
    const { api, s } = store([
      {
        online: true,
        attached_by: [
          { resource: TRM, user_id: 'u_1', mode: 'control', name: 'Ada' },
          { resource: TRM, user_id: 'u_2', mode: 'view', name: 'Bob' },
          { resource: 'trm_2', user_id: 'u_3', mode: 'view', name: 'Carol' },
        ],
      },
    ]);
    s.watch(src, TRM, true);
    s.watch(src, 'trm_2', true);
    await vi.advanceTimersByTimeAsync(0);
    expect(api.machinePresence).toHaveBeenCalledTimes(1);
    expect(s.get(src, TRM)?.people.map((e) => e.name)).toEqual(['Bob']);
    expect(s.get(src, 'trm_2')?.people.map((e) => e.name)).toEqual(['Carol']);
    s.close();
  });

  it('who joined and who left, after the first answer', async () => {
    vi.useFakeTimers();
    const { s } = store([empty, bob, bob, empty]);
    const changes: PresenceChange[] = [];
    s.onChange((c) => changes.push(c));
    s.watch(src, TRM, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(changes).toEqual([]);
    await vi.advanceTimersByTimeAsync(PRESENCE_POLL_MS);
    expect(changes.map((c) => [c.change, c.entry.name])).toEqual([['joined', 'Bob']]);
    await vi.advanceTimersByTimeAsync(PRESENCE_POLL_MS * 2);
    expect(changes.map((c) => [c.change, c.entry.name])).toEqual([
      ['joined', 'Bob'],
      ['left', 'Bob'],
    ]);
    s.close();
  });
});
