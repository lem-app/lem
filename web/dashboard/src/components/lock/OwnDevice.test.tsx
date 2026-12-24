// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// "Is this your own device?", before a browser that is not trusted makes a passkey.

import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeResponse } from '@/api/types';
import { leavePage } from '@/lib/sharing';
import type { LockView, PasskeyView, Passkeys } from '@/lock/keeper';
import { fakeLock, type FakeLock } from '@/test-lock';
import { ALPHA, armedPage, at, BETA, button, count, flush, known, press } from '@/test-lock-screens';
import { list, renderSignedIn } from '@/test-utils';
import { takeTrip, type PressedFor } from '@/session/step-up';
import { LockSection } from './LockSection';

const QUESTION = 'Is this your own device?';
const THEIRS = 'Use my phone or security key';
const MINE = "It's my device";

const asks = () => screen.queryByRole('dialog', { name: QUESTION }) !== null;
const has = (name: string) => screen.queryByRole('button', { name }) !== null;
// What it is told as the dialog goes asks and makes nothing.
const did = (lock: FakeLock) => lock.calls.filter((c) => c.what !== 'leaveNew');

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
  history.replaceState(null, '', '/');
});

const MACHINES = known({ m_a: at('unlocked'), m_b: at('unlocked') });
const off = (trusted = false) => fakeLock({ ...MACHINES, state: 'off', offered: true, trusted });
const PASSKEY: PasskeyView = {
  credentialId: new Uint8Array(16),
  publicKey: new Uint8Array(1),
  algorithm: -7,
  addedAt: 1,
  aaguid: new Uint8Array(16),
  syncable: true,
  name: '',
  was: '',
  usedHere: false,
  state: 'in',
  acceptedBy: [],
};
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

/** Settings, on a page load of its own. goesOn: what the page trusted the browser for as it loaded. */
async function visit(lock: FakeLock, goesOn: PressedFor | null = null) {
  const trustBrowser = vi.fn(async () => {});
  const kept = [goesOn];
  renderSignedIn(<LockSection />, {
    api: {
      machines: async () => ({ machines: [ALPHA, BETA] }),
      resources: async (id: string) => list(id, []),
      trustBrowser,
    },
    lem: {
      lock,
      takePressedFor: () => kept.pop() ?? null,
      session: {
        user: { id: 'u_1', issuer: 'i', name: 'Ada' },
        session_id: 'sd_1',
        short_session: { ends_at: 1_800_000_000_000 },
        step_up_fresh: true,
      } as MeResponse,
    },
  });
  await flush();
  return { trustBrowser };
}
/** The page was left for the provider; what is there for whoever comes back to where that leads. */
function leftFor() {
  expect(to).toHaveBeenCalledTimes(1);
  const url = new URL(to.mock.calls[0]?.[0] ?? '', location.origin);
  expect(url.pathname).toBe('/auth/step-up');
  const back = url.searchParams.get('return_to') ?? '';
  expect(back).toMatch(/^\/settings\/security\?back=[0-9a-f-]{36}$/);
  history.replaceState(null, '', back);
  return takeTrip(sessionStorage);
}
const tap = async (name: string) => {
  await act(async () => fireEvent.click(button(name)));
  await flush();
};

describe('turning Lock on', () => {
  it('is not asked in a browser the person trusts', async () => {
    await visit(off(true));
    await tap('Turn on Lock');
    expect(asks()).toBe(false);
    expect(has('Create passkey')).toBe(true);
  });

  it('asks first in any other, and Cancel leaves everything as it was', async () => {
    const lock = off();
    const { trustBrowser } = await visit(lock);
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

  it('on their own device: leaves to sign in for it, with nothing trusted or made here', async () => {
    const lock = off();
    const { trustBrowser } = await visit(lock);
    await tap('Turn on Lock');
    await press(MINE);
    expect(leftFor()).toMatchObject({ trust: 'sd_1', path: '/settings/lock', what: 'lock-on' });
    expect(asks()).toBe(true);
    expect(trustBrowser).not.toHaveBeenCalled();
    expect(did(lock)).toEqual([]);
  });

  it('goes on once the browser is trusted, without the question, and once', async () => {
    const lock = off(true);
    await visit(lock, 'lock-on');
    expect(asks()).toBe(false);
    expect(screen.getByRole('dialog', { name: 'Turn on Lock' })).toBeTruthy();
    expect(count(lock, 'turnOn')).toBe(0);
    await tap('Cancel');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('asks all the same where the page is told to go on in a browser that is not trusted', async () => {
    const lock = off();
    await visit(lock, 'lock-on');
    expect(asks()).toBe(true);
    expect(did(lock)).toEqual([]);
  });

  it('takes no second click of a double click for the answer', async () => {
    await visit(off());
    await tap('Turn on Lock');
    fireEvent.pointerDown(button(MINE));
    fireEvent.click(button(MINE), { detail: 2 });
    await flush();
    expect(to).not.toHaveBeenCalled();
  });

  it('goes no further where the press cannot be kept', async () => {
    const lock = off();
    await visit(lock);
    await tap('Turn on Lock');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    await press(MINE);
    expect(asks()).toBe(true);
    expect(screen.getByRole('alert').textContent).toBe("This browser couldn't be trusted. Try again.");
    expect(to).not.toHaveBeenCalled();
    expect(did(lock)).toEqual([]);
  });

  it.each(['Cancel', THEIRS])('%s takes back a press given up at the provider', async (answer) => {
    await visit(off());
    await tap('Turn on Lock');
    await press(MINE);
    await tap(answer);
    expect(leftFor()).toBeNull();
  });

  it('on a phone or a security key: goes on, and trusts nothing', async () => {
    const lock = off();
    const { trustBrowser } = await visit(lock);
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
      await new Promise<void>((resolve) => created(() => resolve(), PASSKEY));
      return { locked: ['m_a', 'm_b'], notLocked: [] };
    });
    await visit(lock);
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

describe('adding a passkey', () => {
  it('asks the same, and goes on with a phone or a security key', async () => {
    const lock = on();
    const { trustBrowser } = await visit(lock);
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

  it('is on any device once the browser is trusted, which the person leaves to sign in for', async () => {
    await visit(on());
    await tap('Add passkey');
    await press(MINE);
    expect(leftFor()).toMatchObject({ path: '/settings/lock', what: 'add-passkey' });
    cleanup();
    const lock = on();
    lock.show({ trusted: true });
    lock.answer('look', async () => 'locked');
    await visit(lock, 'add-passkey');
    expect(screen.getByRole('dialog', { name: 'Add passkey' }).textContent).toContain(
      'Create one on this device, a phone or a security key.',
    );
    await tap('Cancel');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
