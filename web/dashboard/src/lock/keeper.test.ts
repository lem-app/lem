// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeLock } from '@/test-lock';
import { attempt } from './changes';
import {
  holdsNothing,
  mayAsk,
  mayHold,
  mayOpen,
  passkeys,
  signalGone,
  signalName,
  type LockView,
  type MachineView,
} from './keeper';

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
  vouched: false,
  shares: null,
  sharesCut: false,
  grants: null,
  links: null,
  accessCut: false,
  inStep: false,
  pinned: null,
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

describe('what a machine may be given of the account', () => {
  const view = (v: Partial<LockView>, m?: MachineView) =>
    fakeLock({ ...v, machines: new Map(m === undefined ? [] : [['m_1', m]]) }).view;
  const open = { kept: 'known', state: 'open' } as const;

  it('anything where no lock is known', () => {
    expect(mayHold(view({ kept: 'none', state: 'off' }), 'm_1')).toBe(true);
    expect(mayHold(view({ kept: 'loading', state: 'off' }), 'm_1')).toBe(false);
    expect(mayHold(view({ kept: 'unreadable', state: 'off' }), 'm_1')).toBe(false);
  });

  const vouched = (m: MachineView): MachineView => ({ ...m, vouched: true });

  it('with Lock on, only one that a person vouched for and that is locked, under this very lock', () => {
    expect(mayHold(view(open, vouched(at('locked', false))), 'm_1')).toBe(true);
    expect(mayHold(view(open, at('locked', false)), 'm_1'), 'by its own word').toBe(false);
    expect(mayOpen(view(open, at('locked', false)), 'm_1')).toBe(true);
    for (const m of [
      undefined,
      at('unlocked', true),
      at('unlocked', false),
      at('offline', false),
      at('changed', false),
      { ...at('locked', false), other: true },
      { ...at('locked', false), split: true },
    ]) {
      const v = view(open, m && vouched(m));
      expect([mayHold(v, 'm_1'), mayOpen(v, 'm_1')], JSON.stringify(m)).toEqual([false, false]);
    }
    const locked = { kept: 'known', state: 'locked' } as const;
    expect(mayHold(view(locked, at('unlocked', true)), 'm_1')).toBe(false);
  });

  it('one that is away may still be locked, and one that stands open is not', () => {
    expect(holdsNothing(view(open, at('unlocked', true)), 'm_1')).toBe(true);
    expect(holdsNothing(view(open, at('offline', false)), 'm_1')).toBe(false);
    expect(holdsNothing(view({ kept: 'none', state: 'off' }, at('unlocked', true)), 'm_1')).toBe(false);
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

describe('a password manager is told that a passkey is gone', () => {
  afterEach(() => void vi.unstubAllGlobals());
  const chromium = { userAgentData: { brands: [] } };

  // Each Apple browser and Firefox on a Mac or an iPhone reaches Apple's passwords, which may take another
  // lock's passkey along.
  it.each([
    ['Chromium', chromium, 1],
    ['any browser that reaches Apple passwords', {}, 0],
  ])('by %s', async (_, navigator, times) => {
    const signal = vi.fn(async () => {});
    vi.stubGlobal('navigator', navigator);
    vi.stubGlobal('PublicKeyCredential', { signalUnknownCredential: signal });
    signalGone('app.lem.test')(Uint8Array.of(1, 2, 3));
    expect(signal.mock.calls).toEqual(Array(times).fill([{ rpId: 'app.lem.test', credentialId: 'AQID' }]));
  });

  it('and nothing goes wrong where it cannot be, or refuses', async () => {
    vi.stubGlobal('navigator', chromium);
    vi.stubGlobal('PublicKeyCredential', undefined);
    signalGone('app.lem.test')(Uint8Array.of(1));
    vi.stubGlobal('PublicKeyCredential', {});
    signalGone('app.lem.test')(Uint8Array.of(1));
    const refused = vi.fn(() => Promise.reject(new DOMException('busy', 'NotAllowedError')));
    vi.stubGlobal('PublicKeyCredential', { signalUnknownCredential: refused });
    signalGone('app.lem.test')(Uint8Array.of(1));
    await new Promise((r) => setTimeout(r));
    expect(refused).toHaveBeenCalledTimes(1);
  });
});

describe('the name a password manager shows', () => {
  afterEach(() => void vi.unstubAllGlobals());

  it('is changed for one lock, by its ID, in any browser that can, and deletes nothing', () => {
    const [name, unknown, all] = [vi.fn(async () => {}), vi.fn(), vi.fn()];
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('PublicKeyCredential', {
      signalCurrentUserDetails: name,
      signalUnknownCredential: unknown,
      signalAllAcceptedCredentials: all,
    });
    signalName('app.lem.test')(Uint8Array.of(1, 2, 3), 'Old');
    expect(name.mock.calls).toEqual([
      [{ rpId: 'app.lem.test', userId: 'AQID', name: 'Old', displayName: 'Old' }],
    ]);
    expect(unknown).not.toHaveBeenCalled();
    expect(all).not.toHaveBeenCalled();
    vi.stubGlobal('PublicKeyCredential', undefined);
    signalName('app.lem.test')(Uint8Array.of(1), 'Old');
  });
});
