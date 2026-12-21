// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Device } from '@/device/device';
import { MemoryDeviceStore } from '@/device/store';
import { must } from '@/test-device';
import { clearKeptOrigin } from './signout';

const ENTRY = { user_id: 'u_1', core: 'a'.repeat(20) };

async function framed(run: () => Promise<boolean>): Promise<{ src: string | null; ok: boolean }> {
  vi.useFakeTimers();
  const p = run();
  await vi.advanceTimersByTimeAsync(1);
  const src = document.querySelector('iframe')?.getAttribute('src') ?? null;
  await vi.runAllTimersAsync();
  return { src, ok: await p };
}

describe('the sign-out clear frames: under the suffix the key was made with', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it("a user with a key: the kept suffix's origin, whatever the page says", async () => {
    const store = new MemoryDeviceStore();
    await new Device('u_1', store, { suffix: 'u.lem.test', locks: null }).identity();
    const { src } = await framed(() => clearKeptOrigin(ENTRY, 'evil.example', '', store));
    expect(src).toBe(`https://a${ENTRY.core}.u.lem.test/__bb/clear`);
  });

  it("a user with no key in this browser: the page's, as at a key's making", async () => {
    const { src } = await framed(() => clearKeptOrigin(ENTRY, 'u.lem.test', '', new MemoryDeviceStore()));
    expect(src).toBe(`https://a${ENTRY.core}.u.lem.test/__bb/clear`);
  });

  it('a key that holds no suffix: no frame, not cleared', async () => {
    const store = new MemoryDeviceStore();
    await new Device('u_1', store, { suffix: 'u.lem.test', locks: null }).identity();
    store.ids.set('u_1', { ...must(store.ids.get('u_1')), suffix: '' });
    const { src, ok } = await framed(() => clearKeptOrigin(ENTRY, 'evil.example', '', store));
    expect(src).toBeNull();
    expect(ok).toBe(false);
  });
});
