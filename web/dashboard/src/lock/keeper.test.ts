// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeLock } from '@/test-lock';
import { attempt } from './changes';
import { mayAsk, passkeys, type LockView, type MachineView } from './keeper';

const at = (stands: MachineView['stands'], off: boolean): MachineView => ({
  stands,
  off,
  on: stands === 'locked',
  behind: false,
  stuck: false,
  split: false,
  unread: false,
  unwritable: false,
  branch: null,
  other: false,
  shares: null,
  sharesCut: false,
});

describe('what a page may ask of a machine by itself', () => {
  const asks = (view: Partial<LockView>, m?: MachineView) =>
    mayAsk(fakeLock({ ...view, machines: new Map(m === undefined ? [] : [['m_1', m]]) }).view, 'm_1');

  it('anything while this browser is not locked', () => {
    expect(asks({ kept: 'none', state: 'off' })).toBe(true);
    expect(asks({ kept: 'known', state: 'open' }, at('locked', false))).toBe(true);
  });

  it('nothing before it knows whether it is', () => {
    expect(asks({ kept: 'loading', state: 'off' })).toBe(false);
    expect(asks({ kept: 'unreadable', state: 'off' }, at('unlocked', true))).toBe(false);
  });

  it('nothing while it is locked, but of a machine that signed that it is off and is there', () => {
    const locked = { kept: 'known', state: 'locked' } as const;
    expect(asks(locked)).toBe(false);
    expect(asks(locked, at('locked', false))).toBe(false);
    expect(asks(locked, at('offline', true))).toBe(false);
    // Called so by the control plane, for an engine that can sign nothing.
    expect(asks(locked, at('unlocked', false))).toBe(false);
    expect(asks(locked, at('unlocked', true))).toBe(true);
  });
});

describe('a browser that can use no passkeys', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['has nobody to ask', undefined],
    ['answers with nothing', { get: async () => null, create: async () => null }],
  ])('is told apart from a dialog that was closed, where it %s', async (_, credentials) => {
    vi.stubGlobal('navigator', { credentials });
    const k = passkeys();
    const asks = [
      () => k.touch({} as PublicKeyCredentialRequestOptions),
      () => k.create({} as PublicKeyCredentialCreationOptions),
    ];
    for (const ask of asks) expect(await attempt(async () => void (await ask()))).toBe('unsupported');
    vi.stubGlobal('PublicKeyCredential', {});
    if (credentials !== undefined)
      for (const ask of asks) expect(await attempt(async () => void (await ask()))).toBe('declined');
  });
});
