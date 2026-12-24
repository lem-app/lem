// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HomePage } from '@/components/pages/HomePage';
import type { Create, LockView, PasskeyView } from '@/lock/keeper';
import { dismissed, FakeAuthenticator, fakeLock, type FakeLock } from '@/test-lock';
import { armedPage, at, button, count, flush, known, press, showLocked, wait } from '@/test-lock-screens';
import { ADD_TEXT } from './AddPasskey';
import { LockSection } from './LockSection';
import { Reminder } from './Reminder';
import { UnlockCard } from './UnlockCard';

const key = (n: number, over: Partial<PasskeyView> = {}): PasskeyView => ({
  credentialId: new Uint8Array(16).fill(n),
  algorithm: -7,
  publicKey: new Uint8Array(91).fill(n),
  addedAt: Date.UTC(2026, 10, 28, 12) / 1000,
  aaguid: new Uint8Array(16),
  syncable: true,
  name: '',
  was: '',
  state: 'in',
  acceptedBy: [],
  usedHere: false,
  ...over,
});
const OPEN: Partial<LockView> = {
  kept: 'known',
  state: 'open',
  offered: true,
  checked: true,
  passkeys: [key(1)],
  ...known({ m_a: at('locked') }),
};
const HERE: Partial<LockView> = { ...OPEN, offer: 'here' };
const SECOND: Partial<LockView> = { ...OPEN, offer: 'second', passkeys: [key(1, { syncable: false })] };
const ADD = 'Add a passkey on this device';

const get = vi.fn();
let create: Create;
let device: FakeAuthenticator;

beforeEach(() => {
  armedPage();
  get.mockReset();
  device = new FakeAuthenticator();
  create = device.create;
  vi.stubGlobal('navigator', {
    ...navigator,
    credentials: {
      get,
      create: (o: { publicKey: PublicKeyCredentialCreationOptions }) => create(o.publicKey),
    },
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const row = (which = 'here') => screen.queryByTestId(`passkey-offer-${which}`);
async function draw(view: Partial<LockView>, ui = <HomePage />): Promise<FakeLock> {
  const lock = fakeLock(view);
  lock.newPasskey = (name, here) => {
    lock.calls.push({ what: 'newPasskey', args: [name, here] });
    return {
      rp: { id: 'app.lem.test', name: 'Lem' },
      user: { id: new Uint8Array(32), name: 'Lem', displayName: 'Lem' },
    } as unknown as PublicKeyCredentialCreationOptions;
  };
  lock.answer('look', async () => 'locked');
  showLocked(ui, lock);
  await flush();
  return lock;
}
const click = (name: string) => act(async () => fireEvent.click(button(name)));
async function created(view = HERE): Promise<FakeLock> {
  const lock = await draw(view);
  await click(ADD);
  await press('Create passkey');
  await vi.waitFor(() => expect(screen.getByRole('dialog', { name: 'Passkey created' })).toBeTruthy());
  return lock;
}

describe('the row', () => {
  it('takes the place of the unlock card, first on Home, and asks nothing by itself', async () => {
    const lock = await draw(HERE);
    const first = row()?.closest('[role=status]');
    expect(first?.parentElement?.firstElementChild).toBe(first);
    expect(first?.textContent).toBe('Add a passkey on this device?AddNot now');
    await wait();
    expect(lock.calls).toEqual([]);
    expect(document.activeElement).toBe(document.body);
    act(() => lock.show({ state: 'locked', offer: null }));
    expect(row()).toBeNull();
  });

  it('is first under Lock in Settings too', async () => {
    await draw(HERE, <LockSection />);
    expect(row()).not.toBeNull();
    expect(row('second')).toBeNull();
  });

  it('gives way to the reminder', async () => {
    await draw(
      { ...HERE, until: Math.floor(Date.now() / 1000) + 3600 },
      <>
        <Reminder />
        <HomePage />
      </>,
    );
    expect(screen.getByText(/^Passkey due by /)).toBeTruthy();
    expect(row()).toBeNull();
  });

  it('is not where a pane or a dialog unlocks', async () => {
    await draw(HERE, <UnlockCard bare />);
    expect(row()).toBeNull();
  });

  it('"Not now" answers for good, and opens nothing', async () => {
    const lock = await draw(HERE);
    await click('Not now');
    expect(lock.calls).toEqual([{ what: 'answered', args: ['here'] }]);
    expect(row()).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('Add passkey in a browser the person does not trust', () => {
  const THERE: Partial<LockView> = { ...OPEN, trusted: false };
  const made = async (attachment: 'platform' | 'cross-platform') => {
    device.attachment = attachment;
    const lock = await draw(THERE, <LockSection />);
    await click('Add passkey');
    await click('Use my phone or security key');
    expect(screen.getByRole('dialog', { name: 'Add passkey' }).textContent).toContain(
      'Create one on a phone or a security key. Then confirm with a passkey you already have.',
    );
    await press('Create passkey');
    return lock;
  };

  it('takes one made on a phone', async () => {
    await made('cross-platform');
    await vi.waitFor(() => expect(screen.getByRole('dialog', { name: 'Passkey created' })).toBeTruthy());
  });

  it('takes none that this device made all the same, and leaves it here for nobody', async () => {
    const lock = await made('platform');
    await vi.waitFor(() => expect(screen.getByRole('alert').textContent).toContain(ADD_TEXT.unusable));
    expect(count(lock, 'leave')).toBe(1);
    expect(count(lock, 'change')).toBe(0);
  });
});

describe('adding one here', () => {
  it('never asks for a second device: what confirms is a passkey the person has, wherever that is', async () => {
    const seen: (string | null)[] = [];
    const lock = await draw(HERE);
    const see = () => seen.push(document.body.textContent);
    see();
    await click(ADD);
    see();
    lock.answer('change', async () => 'declined');
    await press('Create passkey');
    await vi.waitFor(() => expect(button('Use passkey')).toBeTruthy());
    see();
    await press('Use passkey');
    see();
    await click('Cancel');
    see();
    expect(seen.join()).not.toMatch(/scan|phone|tablet|QR|another device/i);
  });

  it('asks for this device alone, says the confirming touch before anything is made, and Cancel is no answer', async () => {
    const lock = await draw(HERE);
    await click(ADD);
    const dialog = screen.getByRole('dialog', { name: 'Add passkey' });
    expect(dialog.textContent).toContain(
      'Create one on this device. Then confirm with a passkey you already have.',
    );
    expect(device.created).toBeNull();
    await click('Cancel');
    expect(count(lock, 'answered')).toBe(0);
    expect(row()).not.toBeNull();
    await click(ADD);
    await press('Create passkey');
    expect(lock.calls.find((c) => c.what === 'newPasskey')?.args[1]).toBe(true);
  });

  it('asks for no second passkey until it is pressed for', async () => {
    const lock = await created();
    await wait();
    await wait();
    expect(count(lock, 'change')).toBe(0);
    expect(get).not.toHaveBeenCalled();
    await press('Use passkey');
    expect(count(lock, 'change')).toBe(1);
  });

  it('says that it is added although the row is gone by then', async () => {
    const lock = await created();
    lock.answer('change', async () => {
      lock.show({ offer: null, passkeys: [key(1), key(2, { credentialId: device.credentialId })] });
      return 'done';
    });
    await press('Use passkey');
    expect(row()).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Passkey added' }).textContent).toContain(
      'It opens your machines from now on.',
    );
  });

  it('the first window closed: none was created, and nothing is left', async () => {
    const lock = await draw(HERE);
    create = async () => {
      throw dismissed();
    };
    await click(ADD);
    await press('Create passkey');
    expect(screen.getByRole('alert').textContent).toBe('No passkey was created.');
    await click('Cancel');
    expect(count(lock, 'leave')).toBe(0);
    expect(row()).not.toBeNull();
  });

  it('this device has one already: that is an answer, and there is nothing to try again', async () => {
    const lock = await draw(HERE);
    create = async () => {
      throw new DOMException('there', 'InvalidStateError');
    };
    await click(ADD);
    await press('Create passkey');
    expect(screen.getByRole('dialog').textContent).toContain(ADD_TEXT.there);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(lock.calls.at(-1)).toEqual({ what: 'answered', args: ['here'] });
    // Beside the cross in the corner.
    await act(async () => screen.getAllByRole('button', { name: 'Close' })[0]?.click());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(row()).toBeNull();
  });

  it('a kind Lem cannot use is given up at once', async () => {
    const lock = await draw(HERE);
    create = async (o) => {
      const c = await device.create(o);
      return { ...c, response: { ...c.response, getPublicKey: () => null } };
    };
    await click(ADD);
    await press('Create passkey');
    await vi.waitFor(() => expect(screen.getByRole('alert').textContent).toBe(ADD_TEXT.unusable));
    expect(count(lock, 'leave')).toBe(1);
  });

  it('the touch not made: the same passkey for another press, and no word to anybody', async () => {
    const lock = await created();
    lock.answer('change', async () => 'declined');
    const again = vi.fn(create);
    create = again;
    await press('Use passkey');
    expect(screen.getByRole('alert').textContent).toBe('No passkey was used.');
    await press('Use passkey');
    expect(count(lock, 'change')).toBe(2);
    expect(again).not.toHaveBeenCalled();
    expect(count(lock, 'leave')).toBe(0);
  });

  it('left after it was made: says what is left behind', async () => {
    const lock = await created();
    await click('Cancel');
    expect(count(lock, 'leave')).toBe(1);
    expect(screen.getByRole('dialog', { name: 'Passkey not added' }).textContent).toContain(
      'The one you just created opens nothing. You can delete it from your password manager.',
    );
    await click('Done');
    expect(row()).not.toBeNull();
  });

  it('left while the confirming touch is on: the words wait for how it ends', async () => {
    const lock = await created();
    let end: (o: 'done' | 'declined') => void = () => {};
    lock.answer('change', () => new Promise((r) => (end = r)));
    await press('Use passkey');
    await click('Cancel');
    expect(screen.queryByRole('dialog', { name: 'Passkey not added' })).toBeNull();
    lock.show({ passkeys: [key(1), key(2, { credentialId: device.credentialId })] });
    await act(async () => end('done'));
    expect(screen.getByRole('dialog', { name: 'Passkey added' })).toBeTruthy();
  });

  it('left where something signed may have it: nothing says that it opens nothing', async () => {
    const lock = await created();
    lock.answer('leave', () => false);
    await click('Cancel');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('another browser was first: says so, and the next try makes another', async () => {
    const lock = await created();
    lock.answer('change', async () => 'lost');
    await press('Use passkey');
    expect(screen.getByRole('dialog').textContent).toContain(ADD_TEXT.lost);
    expect(count(lock, 'leave')).toBe(1);
    await click('Try again');
    await flush();
    expect(button('Create passkey')).toBeTruthy();
  });
});

describe('a second one', () => {
  it('is offered in the list and not on Home, and refused by itself', async () => {
    await draw(SECOND);
    expect(row('second')).toBeNull();
    cleanup();
    const lock = await draw(SECOND, <LockSection />);
    expect(row('second')?.textContent).toBe('Add a second passkey?AddNot now');
    expect(row()).toBeNull();
    await click('Not now');
    expect(lock.calls.filter((c) => c.what === 'answered')).toEqual([{ what: 'answered', args: ['second'] }]);
    expect(row('second')).toBeNull();
    expect(button('Add passkey')).toBeTruthy();
  });

  it('may be on any device', async () => {
    const lock = await draw(SECOND, <LockSection />);
    await click('Add a second passkey');
    await flush();
    expect(screen.getByRole('dialog').textContent).toContain(
      'Create one on this device, a phone or a security key. Then confirm with a passkey you already have.',
    );
    await press('Create passkey');
    expect(lock.calls.find((c) => c.what === 'newPasskey')?.args[1]).toBe(false);
  });
});
