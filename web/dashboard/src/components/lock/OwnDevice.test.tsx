// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// "Is this your own device?", before a browser that is not trusted makes a passkey.

import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError } from '@/api/client';
import type { MeResponse, ProblemCode } from '@/api/types';
import { leavePage } from '@/lib/sharing';
import type { LockView, PasskeyView, Passkeys } from '@/lock/keeper';
import { fakeLock, type FakeLock } from '@/test-lock';
import { ALPHA, armedPage, at, BETA, button, count, flush, known, press } from '@/test-lock-screens';
import { list, renderSignedIn } from '@/test-utils';
import { LockSection } from './LockSection';

const QUESTION = 'Is this your own device?';
const THEIRS = 'Use my phone or security key';
const MINE = "It's my device";
const STEP_UP = '/auth/step-up?return_to=%2Fsettings';

const asks = () => screen.queryByRole('dialog', { name: QUESTION }) !== null;
const has = (name: string) => screen.queryByRole('button', { name }) !== null;
// What it is told as the dialog goes asks and makes nothing.
const did = (lock: FakeLock) => lock.calls.filter((c) => c.what !== 'leaveNew');
const refused = (code: ProblemCode) =>
  new ProblemError({ type: 'about:blank', title: code, status: 403, code });

let to: ReturnType<typeof vi.fn<(url: string) => void>>;
beforeEach(() => {
  armedPage();
  sessionStorage.clear();
  to = vi.fn();
  vi.spyOn(leavePage, 'to').mockImplementation(to);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const MACHINES = known({ m_a: at('unlocked'), m_b: at('unlocked') });
const off = (trusted = false) => fakeLock({ ...MACHINES, state: 'off', offered: true, trusted });
const PASSKEY = {
  credentialId: new Uint8Array(16),
  aaguid: new Uint8Array(16),
  addedAt: 1,
  syncable: true,
  usedHere: false,
  state: 'in',
  acceptedBy: [],
} as unknown as PasskeyView;
const on = (): FakeLock =>
  fakeLock({
    ...known({ m_a: at('locked') }),
    state: 'open',
    kept: 'known',
    checked: true,
    offered: true,
    trusted: false,
    passkeys: [PASSKEY],
  } as Partial<LockView>);

/** Settings, on a page load of its own. trust: what the control plane says to it. */
async function visit(lock: FakeLock, trust: () => Promise<void>, session: Partial<MeResponse> = {}) {
  const trustBrowser = vi.fn(trust);
  const sessionChanged = vi.fn(async () => {
    if (
      (await trustBrowser.mock.results.at(-1)?.value.then(
        () => true,
        () => false,
      )) === true
    )
      lock.show({ trusted: true });
  });
  renderSignedIn(<LockSection />, {
    api: {
      machines: async () => ({ machines: [ALPHA, BETA] }),
      resources: async (id: string) => list(id, []),
      trustBrowser,
    },
    lem: {
      lock,
      sessionChanged,
      session: {
        user: { id: 'u_1', issuer: 'i', name: 'Ada' },
        session_id: 'sd_1',
        ...session,
      } as MeResponse,
    },
  });
  await flush();
  return { trustBrowser, sessionChanged };
}
const tap = async (name: string) => {
  await act(async () => fireEvent.click(button(name)));
  await flush();
};
const yes = async () => {};
const late = async () => Promise.reject(refused('reauth_required'));

describe('turning Lock on', () => {
  it('is not asked in a browser the person trusts', async () => {
    await visit(off(true), yes);
    await tap('Turn on Lock');
    expect(asks()).toBe(false);
    expect(has('Create passkey')).toBe(true);
  });

  it('asks first in any other, and Cancel leaves everything as it was', async () => {
    const lock = off();
    const { trustBrowser } = await visit(lock, yes);
    await tap('Turn on Lock');
    expect(screen.getByRole('dialog', { name: QUESTION }).textContent).toContain(
      'Lock will save a passkey on it or in its password manager. Anyone who can unlock that could use your passkey.',
    );
    expect(did(lock)).toEqual([]);
    await tap('Cancel');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(did(lock)).toEqual([]);
    expect(trustBrowser).not.toHaveBeenCalled();
    expect(lock.view.trusted).toBe(false);
  });

  it('on their own device: trusts the browser, and goes on', async () => {
    const lock = off();
    const { trustBrowser } = await visit(lock, yes);
    await tap('Turn on Lock');
    await press(MINE);
    await flush();
    expect(trustBrowser).toHaveBeenCalledTimes(1);
    expect(lock.view.trusted).toBe(true);
    expect(asks()).toBe(false);
    await press('Create passkey');
    expect(count(lock, 'turnOn')).toBe(1);
    expect(to).not.toHaveBeenCalled();
  });

  it('takes no second click of a double click for the answer', async () => {
    const { trustBrowser } = await visit(off(), yes);
    await tap('Turn on Lock');
    fireEvent.pointerDown(button(MINE));
    fireEvent.click(button(MINE), { detail: 2 });
    await flush();
    expect(trustBrowser).not.toHaveBeenCalled();
  });

  it.each([
    ['refused', async () => Promise.reject(refused('internal'))],
    ['not reached', async () => Promise.reject(new TypeError('offline'))],
  ])('goes no further where the trust was %s', async (_, trust) => {
    const lock = off();
    await visit(lock, trust);
    await tap('Turn on Lock');
    await press(MINE);
    await flush();
    expect(asks()).toBe(true);
    expect(screen.getByRole('alert').textContent).toBe("This browser couldn't be trusted. Try again.");
    expect(did(lock)).toEqual([]);
  });

  it('nor where the page never hears that the browser is trusted', async () => {
    const lock = off();
    const { sessionChanged } = await visit(lock, yes);
    sessionChanged.mockRejectedValue(new Error('offline'));
    await tap('Turn on Lock');
    await press(MINE);
    await flush();
    expect(asks()).toBe(true);
    expect(did(lock)).toEqual([]);
  });

  it('on a phone or a security key: goes on, and trusts nothing', async () => {
    const lock = off();
    const { trustBrowser } = await visit(lock, yes);
    await tap('Turn on Lock');
    await tap(THEIRS);
    expect(asks()).toBe(false);
    await press('Create passkey');
    expect(count(lock, 'turnOn')).toBe(1);
    expect(trustBrowser).not.toHaveBeenCalled();
    expect(lock.view.trusted).toBe(false);
  });

  it.each([
    ['cross-platform', ['hybrid', 'internal'], false],
    ['platform', ['internal'], true],
    // What stands in for the browser's own dialog may not say.
    [null, ['hybrid', 'internal'], true],
    [null, ['usb'], false],
  ])('says so where the device itself saved it: %s %s', async (attachment, transports, warns) => {
    const lock = off();
    vi.stubGlobal('navigator', {
      credentials: {
        create: async () => ({
          rawId: new ArrayBuffer(16),
          authenticatorAttachment: attachment,
          response: { getTransports: () => transports },
        }),
      },
    });
    lock.answer('turnOn', async (k: Passkeys, _name, _machines, created) => {
      await k.create({} as PublicKeyCredentialCreationOptions);
      await new Promise<void>((again) => created(again));
      return { locked: ['m_a', 'm_b'], notLocked: [] };
    });
    await visit(lock, yes);
    await tap('Turn on Lock');
    await tap(THEIRS);
    await press('Create passkey');
    await flush();
    expect(has('Use passkey')).toBe(true);
    const warned = () => screen.queryByText(/^This device saved the passkey/) !== null;
    expect(warned()).toBe(warns);
    await press('Use passkey');
    await flush();
    expect(has('Done')).toBe(true);
    expect(warned()).toBe(warns);
  });
});

describe('a sign-in too old to trust the browser', () => {
  const signedInAgain = { can_trust: true };
  const pressed = async () => {
    const lock = off();
    await visit(lock, late);
    await tap('Turn on Lock');
    await press(MINE);
    await flush();
    expect(to.mock.calls).toEqual([[STEP_UP]]);
    expect(did(lock)).toEqual([]);
    cleanup();
  };

  it('is made anew first, and then the same press goes on without the question', async () => {
    await pressed();
    const lock = off();
    const { trustBrowser } = await visit(lock, yes, signedInAgain);
    expect(trustBrowser).toHaveBeenCalledTimes(1);
    expect(lock.view.trusted).toBe(true);
    expect(asks()).toBe(false);
    await press('Create passkey');
    expect(count(lock, 'turnOn')).toBe(1);
  });

  it.each([
    ['who turned back before it', {}, 0],
    ['in another sign-in', { can_trust: true, session_id: 'sd_2' }, 0],
    ['long after', signedInAgain, 10 * 60_000],
  ])('counts for nobody %s', async (_, session, later) => {
    await pressed();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + later);
    const lock = off();
    const { trustBrowser } = await visit(lock, yes, session);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trustBrowser).not.toHaveBeenCalled();
  });

  it('counts once', async () => {
    await pressed();
    await visit(off(), yes, signedInAgain);
    cleanup();
    const { trustBrowser } = await visit(off(), yes, signedInAgain);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trustBrowser).not.toHaveBeenCalled();
  });

  it('asks again where the trust is refused all the same, and signs in no second time by itself', async () => {
    await pressed();
    const lock = off();
    await visit(lock, late, signedInAgain);
    expect(asks()).toBe(true);
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(to).toHaveBeenCalledTimes(1);
    expect(did(lock)).toEqual([]);
  });
});

describe('adding a passkey', () => {
  it('asks the same, and goes on with a phone or a security key', async () => {
    const lock = on();
    const { trustBrowser } = await visit(lock, yes);
    const before = count(lock, 'look');
    await tap('Add passkey');
    expect(asks()).toBe(true);
    expect(count(lock, 'look')).toBe(before);
    lock.answer('look', async () => 'locked');
    await tap(THEIRS);
    expect(screen.getByRole('dialog', { name: 'Add passkey' }).textContent).toContain(
      'Create one on a phone or a security key.',
    );
    expect(trustBrowser).not.toHaveBeenCalled();
  });

  it('is on any device once the browser is trusted, also after signing in again for it', async () => {
    await visit(on(), late);
    await tap('Add passkey');
    await press(MINE);
    await flush();
    expect(to.mock.calls).toEqual([[STEP_UP]]);
    cleanup();
    const lock = on();
    lock.answer('look', async () => 'locked');
    const { trustBrowser } = await visit(lock, yes, { can_trust: true });
    await flush();
    expect(trustBrowser).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog', { name: 'Add passkey' }).textContent).toContain(
      'Create one on this device, a phone or a security key.',
    );
    await tap('Cancel');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
