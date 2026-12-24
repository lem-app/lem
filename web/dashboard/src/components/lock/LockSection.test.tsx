// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STOP_TEXT, type LockView, type PasskeyView } from '@/lock/keeper';
import { fakeLock } from '@/test-lock';
import {
  ALPHA,
  armedPage,
  at,
  BETA,
  count,
  flush,
  known,
  press,
  showLocked,
  split,
  unread,
} from '@/test-lock-screens';
import { LockSection } from './LockSection';
import { SPLIT_TEXT } from './SplitNotice';

beforeEach(armedPage);
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const PASSKEY: PasskeyView = {
  credentialId: new Uint8Array(16).fill(1),
  algorithm: -7,
  publicKey: new Uint8Array(91).fill(1),
  addedAt: 1_790_000_000,
  aaguid: new Uint8Array(16),
  syncable: true,
  name: '',
  was: '',
  state: 'in',
  acceptedBy: [],
  usedHere: false,
};
const KNOWN = {
  kept: 'known',
  passkeys: [PASSKEY],
  ...known({ m_a: at('locked'), m_b: at('offline') }),
} as const;

async function show(view: Partial<LockView>) {
  const lock = fakeLock(view);
  const { store, lem } = showLocked(<LockSection />, lock);
  await flush();
  await flush();
  return Object.assign(lock, { store, api: lem.api });
}
const has = (name: string) => screen.queryByRole('button', { name }) !== null;
const section = (name: string | RegExp) => screen.queryByRole('region', { name }) !== null;

describe('Lock in Settings', () => {
  it('is not there where it is not offered and no lock is known', async () => {
    const lock = await show({ offered: false });
    expect(section(/^Lock/)).toBe(false);
    expect(count(lock, 'look')).toBe(0);
  });

  it('offers to turn it on, and asks no machine before a press', async () => {
    const lock = await show({ offered: true });
    expect(section('Lock')).toBe(true);
    expect(has('Turn on Lock')).toBe(true);
    expect(screen.getByText(/^Require your passkey to open your machines/)).toBeTruthy();
    expect(has('Turn off')).toBe(false);
    expect(count(lock, 'look')).toBe(0);
  });

  it.each([true, false])('stays in a browser that knows a lock, offered: %s', async (offered) => {
    const lock = await show({ ...KNOWN, offered, state: 'locked' });
    expect(screen.getByTestId('unlock-card')).toBeTruthy();
    expect(has('Turn off')).toBe(false);
    expect(has('Turn on Lock')).toBe(false);
    act(() => lock.show({ state: 'open', checked: true }));
    expect(section('Locked on 1 of 2 machines')).toBe(true);
    // Not so on the one that is not locked.
    expect(screen.queryByText(/^Require your passkey to open your machines/)).toBeNull();
    expect(has('Turn off')).toBe(true);
    expect(screen.queryByTestId('unlock-card')).toBeNull();
    expect(screen.getByRole('list', { name: 'Machines and Lock' })).toBeTruthy();
    // The only place to remove a passkey that was stolen.
    expect(screen.getByRole('list', { name: 'Passkeys' })).toBeTruthy();
  });

  it('asks the machines once each time it is opened', async () => {
    const lock = await show({ ...KNOWN, offered: true, state: 'open' });
    // Not before the list of machines is there: that would ask none, and count as asked.
    const asked = () => lock.calls.filter((c) => c.what === 'look').map((c) => c.args[0]);
    expect(asked()).toEqual([[ALPHA, BETA]]);
    act(() => lock.show({ checked: true }));
    lock.api.machines = async () => ({ machines: [ALPHA, BETA] });
    await act(async () => void (await lock.store.reload()));
    expect(asked()).toHaveLength(1);
  });

  it('asks again when the person comes back to the page, and never where no lock is known', async () => {
    for (const [v, n] of [
      [{ ...KNOWN, state: 'locked' }, 2],
      [{}, 0],
    ] as const) {
      const lock = await show({ ...v, offered: true });
      await act(async () => void window.dispatchEvent(new Event('focus')));
      expect(count(lock, 'look')).toBe(n);
      cleanup();
    }
  });

  it('shows both sides of a split, which passkeys are on one alone, and still offers to turn Lock off', async () => {
    const lock = await show({
      ...KNOWN,
      ...known({ m_a: at('locked'), m_b: split([{ ...PASSKEY, publicKey: new Uint8Array([9]) }]) }),
      state: 'open',
    });
    const notice = within(screen.getByTestId('split-machines'));
    expect(notice.getByText(SPLIT_TEXT.title)).toBeTruthy();
    const sides = within(notice.getByRole('list', { name: 'Lists of passkeys' }));
    expect(sides.getAllByRole('list', { name: 'Machines' }).map((l) => l.textContent)).toEqual([
      'alpha',
      'beta',
    ]);
    for (const l of sides.getAllByRole('list', { name: 'Passkeys' }))
      expect(l.textContent).toMatch(/^Passkey · added .* · only here$/);
    expect(notice.getByText(SPLIT_TEXT.next)).toBeTruthy();
    expect(notice.queryByText(SPLIT_TEXT.alone)).toBeNull();
    expect(has('Turn off')).toBe(true);
    act(() => lock.show(known({ m_a: at('locked'), m_b: at('locked', { behind: true }) })));
    expect(screen.queryByTestId('split-machines'), 'one that is only behind').toBeNull();
    act(() => lock.show(known({ m_a: at('locked'), m_b: unread })));
    expect(screen.queryByTestId('split-machines'), 'one that could not be checked').toBeNull();
  });

  it('shows a split also of a machine that is left off the list', async () => {
    await show({ ...KNOWN, ...known({ m_a: at('locked'), m_hidden: split([]) }), state: 'open' });
    expect(screen.getByTestId('split-machines').textContent).toContain('Not in your list (hidden)');
  });

  it('with every machine on another side it offers no Change, for none would take it', async () => {
    await show({ ...KNOWN, ...known({ m_a: split([]), m_b: split([]) }), state: 'open' });
    expect(screen.getByText(SPLIT_TEXT.alone)).toBeTruthy();
    expect(has('Turn off')).toBe(false);
    expect(has('Add passkey')).toBe(false);
    expect(screen.queryByRole('button', { name: /^Remove Passkey/ })).toBeNull();
  });

  it.each([
    ['could not be checked', unread],
    ['cannot write', at('locked', { stuck: true, unwritable: true })],
    ['is not locked', at('unlocked')],
    ['was not locked when last heard', at('offline', { off: true })],
    ['was never heard', undefined],
  ])('sends nobody to clear this browser while a machine %s', async (_, m_b) => {
    const m = { m_a: split([]), ...(m_b && { m_b }) };
    await show({ ...KNOWN, ...known(m), state: 'open' });
    expect(screen.getByText(SPLIT_TEXT.next)).toBeTruthy();
    expect(screen.queryByText(SPLIT_TEXT.alone)).toBeNull();
  });

  it('one that was removed from the account is said to be, and can be forgotten', async () => {
    const m = { m_a: split([]), m_b: split([]), m_gone: at('offline', { on: true }) };
    const lock = await show({ ...KNOWN, ...known(m), state: 'open' });
    expect(screen.queryByText(SPLIT_TEXT.alone)).toBeNull();
    expect(has('Turn off')).toBe(false);
    const notice = within(screen.getByTestId('split-machines'));
    expect(notice.getByText(SPLIT_TEXT.gone)).toBeTruthy();
    fireEvent.click(notice.getByRole('button', { name: /^Forget / }));
    expect(lock.calls.find((c) => c.what === 'forget')?.args[0]).toBe('m_gone');
  });

  it('with Lock off tells of a machine that is still locked, also where Lock is no longer offered', async () => {
    const still = { kept: 'known', ...known({ m_b: at('offline', { on: true }) }) } as const;
    for (const offered of [true, false]) {
      await show({ ...still, offered, state: 'off' });
      expect(screen.getByRole('list', { name: 'Machines and Lock' }).textContent).toContain('beta');
      expect(has('Turn on Lock')).toBe(offered);
      cleanup();
    }
  });

  it('keeps the way back for lost passkeys on screen for its last step', async () => {
    const lock = await show({ ...KNOWN, offered: true, state: 'locked' });
    lock.answer('unlock', async () => 'declined');
    await press('Use passkey');
    act(() => screen.getByRole('button', { name: 'I lost my passkeys' }).click());
    act(() => lock.show({ state: 'off', ...known({ m_a: at('unlocked'), m_b: at('unlocked') }) }));
    expect(screen.getByTestId('all-lost')).toBeTruthy();
    expect(has('Turn on Lock')).toBe(true);
    act(() => screen.getByRole('button', { name: 'Back' }).click());
    expect(screen.queryByTestId('all-lost')).toBeNull();
    expect(screen.queryByTestId('unlock-card')).toBeNull();
  });

  it('offers another lock where nobody may be able to open the one there is', async () => {
    await show({ ...KNOWN, offered: true, state: 'locked', mayRetire: true });
    expect(screen.getByTestId('unlock-card')).toBeTruthy();
    expect(has('Turn on Lock')).toBe(true);
  });

  it('says that this browser cannot read what it kept, and never that Lock is off', async () => {
    await show({ offered: true, kept: 'unreadable' });
    expect(screen.getByText(STOP_TEXT.storage)).toBeTruthy();
    await show({ offered: true, kept: 'unreadable', unread: 'newer' });
    expect(screen.getByText(STOP_TEXT.newer)).toBeTruthy();
    expect(has('Turn on Lock')).toBe(false);
  });

  it('offers nothing before it was read', async () => {
    await show({ offered: true, kept: 'loading' });
    expect(section('Lock')).toBe(true);
    expect(has('Turn on Lock')).toBe(false);
  });

  it('asks first whether the person changed accounts', async () => {
    await show({ offered: true, account: true });
    expect(screen.getByTestId('account-card')).toBeTruthy();
    expect(has('Turn on Lock')).toBe(false);
  });
});
