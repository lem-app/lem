// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LemContext, useLem } from '@/app-context';
import { LockStop, type Outcome } from '@/lock/keeper';
import { dismissed, fakeLock } from '@/test-lock';
import { armedPage, at, button, count, flush, known, press, showLocked, wait } from '@/test-lock-screens';
import { AccountCard, UnlockCard } from './UnlockCard';

beforeEach(armedPage);
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('The unlock card', () => {
  it('asks for one touch after a press made on it, and tells who opened it', async () => {
    const lock = fakeLock({ state: 'locked' });
    const done = vi.fn();
    showLocked(<UnlockCard onUnlocked={done} />, lock);
    expect(screen.getByRole('region', { name: 'Unlock this browser' })).toBeTruthy();
    await press('Unlock');
    expect(lock.calls.map((c) => [c.what, c.args[1]])).toEqual([['unlock', undefined]]);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('takes no press begun before it was on screen', async () => {
    const lock = fakeLock({ state: 'locked' });
    showLocked(<UnlockCard />, lock);
    fireEvent.pointerDown(button('Unlock'));
    fireEvent.click(button('Unlock'), { detail: 1 });
    await flush();
    expect(count(lock, 'unlock'), 'a press meant for something else raised the passkey dialog').toBe(0);
  });

  it('asks nothing by itself, and one press at a time', async () => {
    const lock = fakeLock({ state: 'locked' });
    let end: (o: Outcome) => void = () => {};
    lock.answer('unlock', () => new Promise((r) => (end = r)));
    showLocked(<UnlockCard />, lock);
    await wait();
    await wait();
    expect(count(lock, 'unlock')).toBe(0);
    await press('Unlock');
    await press('Unlock');
    expect(count(lock, 'unlock')).toBe(1);
    await act(async () => end('done'));
  });

  it.each([
    ['declined', 'No passkey was used.'],
    ['other-passkey', 'That passkey belongs to another lock. Choose a different one.'],
    ['removed', 'That passkey was removed from Lock. Choose a different one.'],
    ['unsupported', 'This browser cannot use passkeys. Open Lem in another browser.'],
    ['no-machine', 'Your machines are offline. One of them has to be online.'],
  ] as const)('%s: says so, opens nothing, and takes another press', async (out, words) => {
    const lock = fakeLock({ state: 'locked' });
    lock.answer('unlock', async () => out);
    const done = vi.fn();
    showLocked(<UnlockCard onUnlocked={done} />, lock);
    await press('Unlock');
    expect(screen.getByRole('alert').textContent).toBe(words);
    expect(done).not.toHaveBeenCalled();
    await press('Unlock');
    expect(count(lock, 'unlock')).toBe(2);
  });

  it('a stop keeps its own words, any other error gives no detail away', async () => {
    const lock = fakeLock({ state: 'locked' });
    lock.answer('unlock', async () => {
      throw new LockStop('clock');
    });
    showLocked(<UnlockCard />, lock);
    await press('Unlock');
    expect(screen.getByRole('alert').textContent).toContain('clock');
    lock.answer('unlock', async () => {
      throw new Error('from the control plane');
    });
    await press('Unlock');
    expect(screen.getByRole('alert').textContent).toBe('That did not work. Try again.');
  });

  it('closes the passkey dialog when it goes', async () => {
    const lock = fakeLock({ state: 'locked' });
    let signal: AbortSignal | null | undefined;
    const get = vi.fn(
      (o: CredentialRequestOptions) =>
        new Promise((_, reject) => {
          signal = o.signal;
          o.signal?.addEventListener('abort', () => reject(dismissed()));
        }),
    );
    vi.stubGlobal('navigator', { ...navigator, userAgent: '', credentials: { get } });
    lock.answer('unlock', async (k) => {
      await k.touch({ challenge: new Uint8Array(1) }).catch(() => undefined);
      return 'declined';
    });
    const { unmount } = showLocked(<UnlockCard />, lock);
    await press('Unlock');
    expect(signal?.aborted).toBe(false);
    unmount();
    expect(signal?.aborted).toBe(true);
  });

  it('names what the same press opens, cleaned, each name in a row of its own', async () => {
    const lock = fakeLock({ state: 'locked' });
    const opens = { name: 'sh\u202eell', machine: 'alpha', note: <p>It costs one connection.</p> };
    showLocked(<UnlockCard opens={opens} />, lock);
    expect(screen.getAllByRole('definition').map((d) => d.textContent)).toEqual(['shell', 'alpha']);
    expect(screen.getByText('It costs one connection.')).toBeTruthy();
    await press('Unlock and open');
    expect(count(lock, 'unlock')).toBe(1);
  });

  it('says that it asks the machines first, where it does', async () => {
    const lock = fakeLock({ state: 'locked' });
    lock.answer('unlock', () => new Promise(() => {}));
    showLocked(<UnlockCard />, lock);
    await press('Unlock');
    expect(screen.queryByText('Asking your machines…')).toBeNull();
    act(() => lock.show({ asking: true }));
    expect(screen.getByText('Asking your machines…')).toBeTruthy();
  });

  it('takes no press that began under another name', async () => {
    const lock = fakeLock({ state: 'locked' });
    let rename: (n: string) => void = () => {};
    function Renamed() {
      const [name, setName] = useState('shell');
      rename = setName;
      return <UnlockCard opens={{ name, machine: 'alpha' }} />;
    }
    showLocked(<Renamed />, lock);
    await wait();
    fireEvent.pointerDown(button('Unlock and open'));
    act(() => rename('other'));
    fireEvent.click(button('Unlock and open'), { detail: 1 });
    expect(count(lock, 'unlock')).toBe(0);
  });

  it("asks for the passkey of the machine's own lock where that is another", async () => {
    const lock = fakeLock({ state: 'open' });
    showLocked(<UnlockCard machineId="m_a" />, lock);
    expect(screen.queryByText(/has another lock/)).toBeNull();
    act(() => lock.show(known({ m_a: at('locked', { other: true }) })));
    expect(screen.getByText(/has another lock/)).toBeTruthy();
    await press('Unlock');
    expect(lock.calls[0]?.args[1]).toBe('m_a');
  });

  it('speaks of no other lock in a browser that is locked itself: it may never have had one', async () => {
    const lock = fakeLock({ state: 'locked', ...known({ m_a: at('locked', { other: true }) }) });
    showLocked(<UnlockCard machineId="m_a" />, lock);
    expect(screen.queryByText(/has another lock/)).toBeNull();
    expect(screen.getByText('Your passkey lets it open your machines for 30 days.')).toBeTruthy();
    await press('Unlock');
    expect(lock.calls[0]?.args[1]).toBe('m_a');
  });
});

describe('Help on the unlock card', () => {
  const lostLink = () => screen.queryByRole('button', { name: 'I lost my passkeys' });

  it('comes only after a try, and the phone only where no passkey was used', async () => {
    const lock = fakeLock({ state: 'locked' });
    showLocked(<UnlockCard />, lock);
    await wait();
    expect(lostLink()).toBeNull();
    expect(screen.queryByTestId('phone-help')).toBeNull();
    lock.answer('unlock', async () => 'other-passkey');
    await press('Unlock');
    expect(lostLink()).not.toBeNull();
    expect(screen.queryByTestId('phone-help')).toBeNull();
    lock.answer('unlock', async () => 'declined');
    await press('Unlock');
    expect(screen.getByTestId('phone-help')).toBeTruthy();
  });

  it.each([['no-machine'], ['unsupported'], ['throws']] as const)(
    'leads to the way back only where a passkey was asked for: not after %s',
    async (how) => {
      const lock = fakeLock({ state: 'locked' });
      lock.answer('unlock', async () => {
        if (how === 'throws') throw new Error('x');
        return how;
      });
      showLocked(<UnlockCard />, lock);
      await press('Unlock');
      expect(screen.getByRole('alert')).toBeTruthy();
      expect(lostLink()).toBeNull();
    },
  );

  it.each([['declined'], ['other-passkey'], ['removed']] as const)(
    'leads to the way back after %s',
    async (how) => {
      const lock = fakeLock({ state: 'locked' });
      lock.answer('unlock', async () => how);
      showLocked(<UnlockCard />, lock);
      await press('Unlock');
      expect(lostLink()).not.toBeNull();
    },
  );

  it('every passkey lost takes the place of the card, and Back brings it back', async () => {
    const lock = fakeLock({ state: 'locked' });
    lock.answer('unlock', async () => 'declined');
    showLocked(<UnlockCard />, lock);
    await press('Unlock');
    await press('I lost my passkeys');
    expect(screen.getByRole('region', { name: 'Every passkey lost' })).toBe(screen.getByTestId('all-lost'));
    expect(screen.queryByTestId('unlock-card')).toBeNull();
    await press('Back');
    expect(screen.getByTestId('unlock-card')).toBeTruthy();
    expect(count(lock, 'unlock')).toBe(1);
  });
});

describe('The card for another account', () => {
  it('takes no press that began under another name', async () => {
    const lock = fakeLock();
    let rename: (n: string) => void = () => {};
    function Renamed() {
      const lem = useLem();
      const [name, setName] = useState('Ada');
      rename = setName;
      const session = { ...lem.session, user: { ...lem.session.user, email: undefined, name } };
      return (
        <LemContext.Provider value={{ ...lem, session }}>
          <AccountCard />
        </LemContext.Provider>
      );
    }
    showLocked(<Renamed />, lock);
    await wait();
    fireEvent.pointerDown(button('I changed accounts'));
    act(() => rename('Eve'));
    fireEvent.click(button('I changed accounts'), { detail: 1 });
    expect(count(lock, 'accept')).toBe(0);
  });

  it('names who is signed in and goes on only at a press on it', async () => {
    const lock = fakeLock();
    showLocked(<AccountCard />, lock);
    expect(screen.getByRole('region', { name: 'Did you change accounts?' })).toBeTruthy();
    expect(screen.getByRole('definition').textContent).toBe('Ada');
    fireEvent.pointerDown(button('I changed accounts'));
    fireEvent.click(button('I changed accounts'), { detail: 1 });
    expect(count(lock, 'accept')).toBe(0);
    await press('I changed accounts');
    expect(count(lock, 'accept')).toBe(1);
    expect(count(lock, 'unlock')).toBe(0);
  });
});
