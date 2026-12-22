// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Create, LockView, PasskeyView } from '@/lock/keeper';
import { dismissed, FakeAuthenticator, fakeLock, type FakeLock } from '@/test-lock';
import { armedPage, at, button, count, flush, known, press, showLocked } from '@/test-lock-screens';
import { machine } from '@/test-utils';
import { ADD_TEXT } from './AddPasskey';
import { VERIFY_FIRST } from './VerifyMachine';
import { PasskeyList } from './PasskeyList';

const DAY = Date.UTC(2026, 10, 28, 12) / 1000;
const key = (n: number, over: Partial<PasskeyView> = {}): PasskeyView => ({
  credentialId: new Uint8Array(16).fill(n),
  algorithm: -7,
  publicKey: new Uint8Array(91).fill(n),
  addedAt: DAY,
  aaguid: new Uint8Array(16),
  syncable: true,
  state: 'in',
  acceptedBy: [],
  ...over,
});
const OPEN: Partial<LockView> = { state: 'open', checked: true, ...known({ m_a: at('locked') }) };

// Pressed as it comes on screen.
async function early(name: string): Promise<void> {
  await act(async () => {
    fireEvent.pointerDown(button(name));
    fireEvent.click(button(name), { detail: 1 });
  });
  await flush();
}

beforeEach(armedPage);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const rows = () => within(screen.getByRole('list', { name: 'Passkeys' })).getAllByRole('listitem');
const names = (label: string) =>
  within(screen.getByRole('list', { name: label }))
    .getAllByRole('listitem')
    .map((li) => li.textContent);
const removes = () => screen.queryAllByRole('button', { name: /^Remove Passkey, added / });
async function draw(view: Partial<LockView>, lock = fakeLock()): Promise<FakeLock> {
  lock.show({ ...OPEN, ...view });
  showLocked(<PasskeyList />, lock);
  await flush();
  return lock;
}
const openRemove = async () => {
  await act(async () => removes()[0]?.click());
  // It arms once the code is there.
  await vi.waitFor(() => expect(screen.getByTestId('passkey-code').textContent).not.toBe(''));
  await flush();
};

describe('the passkeys of the lock', () => {
  it('a row is a name, whether it can sync, and its day; never when it was last used', async () => {
    await draw({ passkeys: [key(1), key(2, { syncable: false })] });
    expect(rows()[0]?.textContent).toContain('Can sync · added ');
    expect(rows()[1]?.textContent).toContain('On one device · added ');
    expect(document.body.textContent).not.toMatch(/last used|used today/i);
  });

  it('the only passkey left has no Remove, whatever else is on its way out', async () => {
    const lock = await draw({ passkeys: [key(1)] });
    expect(removes()).toHaveLength(0);
    act(() => lock.show({ passkeys: [key(1), key(2, { state: 'removing' })] }));
    expect(removes()).toHaveLength(0);
    act(() => lock.show({ passkeys: [key(1), key(2, { state: 'adding' })] }));
    expect(removes()).toHaveLength(0);
    act(() => lock.show({ passkeys: [key(1), key(2)] }));
    expect(removes()).toHaveLength(2);
  });

  it('a browser that is not unlocked reads the list and changes nothing', async () => {
    await draw({ state: 'locked', passkeys: [key(1), key(2)] });
    expect(rows()).toHaveLength(2);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('removed only by a machine that says so, and still named where one would let it in', async () => {
    const both = known({ m_a: at('locked'), m_b: at('locked') });
    const lock = await draw({
      ...both,
      pending: 'remove',
      passkeys: [key(1), key(2, { state: 'removing' })],
    });
    // Online and not asked yet, or away: named, and nothing is said to be waited for.
    expect(rows()[1]?.textContent).toContain('Not removed yet');
    expect(names('Not taken by')).toEqual(['alpha', 'beta']);
    act(() =>
      lock.show({ pending: null, passkeys: [key(1), key(2, { state: 'removed', acceptedBy: ['m_b'] })] }),
    );
    expect(rows()[1]?.textContent).toContain('Not removed everywhere yet');
    expect(names('Still opens')).toEqual(['beta']);
  });

  it('a machine left off the control plane list is named all the same', async () => {
    await draw({
      ...known({ m_a: at('locked'), m_hidden: at('behind') }),
      passkeys: [key(1), key(2, { state: 'removed', acceptedBy: ['m_hidden'] })],
    });
    expect(names('Still opens')).toEqual(['Not in your list (hidden)']);
  });

  it('a machine named like a sentence stands in a row of its own, never in one of Lem’s', async () => {
    const lock = fakeLock({ ...OPEN, passkeys: [key(1), key(2, { state: 'removed', acceptedBy: ['m_a'] })] });
    showLocked(<PasskeyList />, lock, [machine('m_a', 'nothing. It is gone everywhere')]);
    await flush();
    const name = screen.getByText('nothing. It is gone everywhere');
    expect(name.closest('li')?.textContent).toBe('nothing. It is gone everywhere');
  });

  it('says so while no machine has answered', async () => {
    const lock = await draw({ checked: false, passkeys: [key(1)] });
    expect(screen.getByRole('status').textContent).toMatch(/may be out of date/);
    act(() => lock.show({ checked: true }));
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('removing one', () => {
  const two = { passkeys: [key(1), key(2)] };

  it('shows the code to compare, and one press signs one Change of that passkey', async () => {
    const lock = await draw(two);
    await openRemove();
    expect(screen.getByTestId('passkey-code').textContent).toMatch(/^([A-Z2-7]{4}-){4}[A-Z2-7]{4}$/);
    expect(count(lock, 'change')).toBe(0);
    await press('Remove passkey');
    expect(count(lock, 'change')).toBe(1);
    expect(lock.calls.at(-1)?.args[0]).toEqual({ remove: key(1).credentialId });
  });

  it('signed is not removed: the dialog says so until a machine shows it', async () => {
    const lock = await draw(two);
    lock.answer('change', async () => {
      lock.show({ pending: 'remove', passkeys: [key(1, { state: 'removing' }), key(2)] });
      return 'done';
    });
    await openRemove();
    await press('Remove passkey');
    expect(screen.getByRole('heading', { name: 'Not removed yet' })).toBeTruthy();
    act(() =>
      lock.show({ pending: null, passkeys: [key(1, { state: 'removed', acceptedBy: ['m_b'] }), key(2)] }),
    );
    expect(screen.getByRole('heading', { name: 'Not removed everywhere yet' })).toBeTruthy();
    expect(names('May still open')).toEqual(['beta']);
  });

  it.each(['key', 'unknown', 'fork', 'joining', 'other', 'behind'] as const)(
    'a machine that is %s may still take it: named, and not called removed',
    async (stands) => {
      const lock = await draw({ ...two, ...known({ m_a: at('locked'), m_b: at('locked') }) });
      await openRemove();
      await press('Remove passkey');
      act(() => lock.show({ passkeys: [key(2)], ...known({ m_a: at('locked'), m_b: at(stands) }) }));
      expect(screen.getByRole('heading', { name: 'Not removed everywhere yet' })).toBeTruthy();
      expect(names('May still open')).toEqual(['beta']);
      act(() => lock.show(known({ m_a: at('locked'), m_b: at('locked') })));
      expect(screen.getByRole('heading', { name: 'Passkey removed' })).toBeTruthy();
    },
  );

  it('what this browser keeps can no longer be read: nothing is called removed', async () => {
    const lock = await draw(two);
    await openRemove();
    await press('Remove passkey');
    act(() => lock.show({ kept: 'unreadable', state: 'off', passkeys: [], machines: new Map() }));
    expect(screen.getByRole('heading', { name: 'Lock could not be checked' })).toBeTruthy();
  });

  it('refused for want of a verified machine: it is named, and its way out goes with the words', async () => {
    const lock = await draw({ ...two, ...known({ m_a: at('key', false) }) });
    lock.answer('change', async () => 'no-machine');
    await openRemove();
    await press('Remove passkey');
    expect(screen.getByRole('alert').textContent).toBe(VERIFY_FIRST);
    expect(names('Not verified')).toEqual(['alphaVerify']);
    act(() => lock.show(known({ m_a: at('locked') })));
    expect(screen.queryByRole('alert')).toBeNull();
    // Nobody to verify: the plain words.
    act(() => lock.show(known({ m_a: at('locked', false) })));
    await press('Remove passkey');
    expect(screen.getByRole('alert').textContent).toMatch(/^No answer from any/);
  });

  it('a press before the button is armed signs nothing', async () => {
    const lock = await draw(two);
    await openRemove();
    await early('Remove passkey');
    expect(count(lock, 'change')).toBe(0);
  });

  it('a Change that another browser overtook is not called removed', async () => {
    const lock = await draw(two);
    await openRemove();
    await press('Remove passkey');
    act(() => lock.show({ lost: 'remove', pending: null, ...two }));
    expect(screen.getByRole('heading', { name: 'Passkey not removed' })).toBeTruthy();
  });

  it.each([
    ['declined', 'No passkey was used.'],
    ['no-passkey-stays', 'Add another passkey first.'],
  ] as const)('%s: nothing changed, and it says why', async (outcome, words) => {
    const lock = await draw(two);
    lock.answer('change', async () => outcome);
    await openRemove();
    await press('Remove passkey');
    expect(screen.getByRole('alert').textContent).toBe(words);
    expect(screen.getByRole('alertdialog')).toBeTruthy();
  });
});

describe('adding one', () => {
  const signals = vi.fn(async () => {});
  let phone: FakeAuthenticator;
  let create: Create;
  const options = {
    rp: { id: 'app.lem.test', name: 'Lem' },
    user: { id: new Uint8Array(32), name: 'Lem', displayName: 'Lem' },
  } as unknown as PublicKeyCredentialCreationOptions;

  beforeEach(() => {
    signals.mockClear();
    phone = new FakeAuthenticator();
    create = phone.create;
    vi.stubGlobal('PublicKeyCredential', { signalUnknownCredential: signals });
    vi.stubGlobal('navigator', {
      ...navigator,
      credentials: { create: (o: { publicKey: PublicKeyCredentialCreationOptions }) => create(o.publicKey) },
    });
  });

  async function openAdd(view: Partial<LockView> = {}, answer: 'locked' | 'silent' | 'none' = 'locked') {
    const lock = fakeLock();
    lock.newPasskey = () => options;
    lock.answer('look', async () => answer);
    await draw({ passkeys: [key(1)], ...view }, lock);
    await act(async () => button('Add passkey').click());
    await flush();
    return lock;
  }

  it('one press makes it, and a passkey that is there already signs for it', async () => {
    const lock = await openAdd();
    lock.answer('change', async () => {
      lock.show({ pending: 'add' });
      return 'done';
    });
    await press('Create passkey');
    await vi.waitFor(() => expect(count(lock, 'change')).toBe(1));
    await flush();
    expect(lock.calls.at(-1)?.args[0]).toMatchObject({ add: { credentialId: phone.credentialId } });
    // Signed is not taken.
    expect(screen.getByRole('heading', { name: 'Passkey not added yet' })).toBeTruthy();
    expect(names('Not taken by')).toEqual(['alpha', 'beta']);
    act(() => lock.show({ pending: null, passkeys: [key(1), key(2, { credentialId: phone.credentialId })] }));
    expect(screen.getByRole('heading', { name: 'Passkey added' })).toBeTruthy();
    cleanup();
    expect(signals).not.toHaveBeenCalled();
  });

  it('the second touch closed: another press uses the same passkey, and leaving calls it unknown', async () => {
    const lock = await openAdd();
    lock.answer('change', async () => 'declined');
    await press('Create passkey');
    await vi.waitFor(() => expect(button('Use passkey').disabled).toBe(false));
    const made = vi.fn(create);
    create = made;
    await press('Use passkey');
    await vi.waitFor(() => expect(count(lock, 'change')).toBe(2));
    expect(made).not.toHaveBeenCalled();
    await flush();
    expect(signals).not.toHaveBeenCalled();
    cleanup();
    expect(signals).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['lost', async () => 'lost' as const],
    [
      'a failure nobody can place',
      async () => {
        throw new Error('gone');
      },
    ],
  ])('%s: a machine may have it, so it is never called unknown', async (_, change) => {
    const lock = await openAdd();
    lock.answer('change', change as never);
    await press('Create passkey');
    await vi.waitFor(() => expect(count(lock, 'change')).toBe(1));
    await flush();
    cleanup();
    expect(signals).not.toHaveBeenCalled();
  });

  it('a press before the button is armed makes nothing', async () => {
    const made = vi.fn(phone.create);
    create = made;
    await openAdd();
    await early('Create passkey');
    expect(made).not.toHaveBeenCalled();
  });

  it('the dialog closed at the first touch: nothing is signed', async () => {
    const lock = await openAdd();
    create = async () => {
      throw dismissed();
    };
    await press('Create passkey');
    await flush();
    expect(screen.getByRole('alert').textContent).toBe('No passkey was used.');
    expect(count(lock, 'change')).toBe(0);
  });

  it('a device that has one already says to use another', async () => {
    await openAdd();
    create = async () => {
      throw new DOMException('there', 'InvalidStateError');
    };
    await press('Create passkey');
    await flush();
    expect(screen.getByRole('alert').textContent).toBe(ADD_TEXT.here);
  });

  it.each(['silent', 'none'] as const)(
    'no machine vouches for the list (%s): no passkey is offered',
    async (found) => {
      await openAdd({}, found);
      expect(screen.queryByRole('button', { name: 'Create passkey' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    },
  );

  it('only a machine that is not verified answers: the refusal names it, and verifying it there goes on', async () => {
    const keyed = known({ m_a: at('key', false), m_b: at('locked', false) });
    const lock = await openAdd(keyed, 'silent');
    expect(screen.getByText(VERIFY_FIRST)).toBeTruthy();
    expect(document.body.textContent).not.toContain('No answer from any');
    expect(names('Not verified')).toEqual(['alphaVerify']);
    lock.answer('trust', async () => {
      lock.show(known({ m_a: at('locked'), m_b: at('locked', false) }));
      return true;
    });
    lock.answer('look', async () => 'locked');
    await act(async () => button('Verify alpha').click());
    fireEvent.change(screen.getByLabelText('Machine key'), { target: { value: 'ABCD' } });
    await act(async () => void fireEvent.submit(screen.getByLabelText('Machine key')));
    await flush();
    expect(lock.calls.find((c) => c.what === 'trust')?.args).toEqual(['m_a', 'ABCD']);
    expect(button('Create passkey')).toBeTruthy();
  });

  it('there are eight: no passkey is offered', async () => {
    await openAdd({ passkeys: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => key(n)) });
    expect(screen.getByText(ADD_TEXT.full)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Create passkey' })).toBeNull();
  });
});
