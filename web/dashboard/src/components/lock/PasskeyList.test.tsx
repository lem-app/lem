// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Create, LockView, PasskeyView } from '@/lock/keeper';
import { dismissed, FakeAuthenticator, fakeLock, type FakeLock } from '@/test-lock';
import {
  armedPage,
  at,
  button,
  count,
  flush,
  known,
  press,
  showLocked,
  split,
  unread,
} from '@/test-lock-screens';
import { machine } from '@/test-utils';
import { ADD_TEXT } from './AddPasskey';
import { PasskeyList } from './PasskeyList';

const DAY = Date.UTC(2026, 10, 28, 12) / 1000;
const key = (n: number, over: Partial<PasskeyView> = {}): PasskeyView => ({
  credentialId: new Uint8Array(16).fill(n),
  algorithm: -7,
  publicKey: new Uint8Array(91).fill(n),
  addedAt: DAY,
  aaguid: new Uint8Array(16),
  syncable: true,
  name: '',
  was: '',
  state: 'in',
  acceptedBy: [],
  usedHere: false,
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

  it('says where a passkey is kept, and which one was used in this browser', async () => {
    const kept = (id: string) => Uint8Array.from(Buffer.from(id.replaceAll('-', ''), 'hex'));
    const ids = {
      'adce0002-35bc-c60a-648b-0b25f1f05503': 'Chrome on a Mac',
      'b5397666-4885-aa6b-cebf-e52262a439a2': 'Browser on a Mac',
      '771b48fd-d3d4-4f74-9232-fc157ab0507a': 'Edge on a Mac',
      'd3452668-01fd-4c12-926c-83a4204853aa': 'Microsoft Password Manager',
    };
    const passkeys = Object.keys(ids).map((id, i) => key(i, { aaguid: kept(id), usedHere: i === 1 }));
    await draw({ passkeys });
    const texts = rows().map((r) => r.textContent ?? '');
    Object.values(ids).forEach((name, i) => expect(texts[i]).toContain(name));
    expect(texts.map((t) => t.includes(' · used in this browser'))).toEqual([false, true, false, false]);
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
    expect(names('Waiting for')).toEqual(['alpha', 'beta']);
    // Off when last heard: another browser may have locked it since.
    act(() => lock.show(known({ m_a: at('locked'), m_b: at('offline', { off: true }) })));
    expect(names('Waiting for')).toEqual(['alpha', 'beta']);
    act(() => lock.show(known({ m_a: at('locked'), m_b: at('unlocked', { off: true }) })));
    expect(names('Waiting for')).toEqual(['alpha']);
    act(() =>
      lock.show({
        ...both,
        pending: null,
        passkeys: [key(1), key(2, { state: 'removed', acceptedBy: ['m_b'] })],
      }),
    );
    expect(rows()[1]?.textContent).toContain('Not removed everywhere yet');
    expect(names('Still opens')).toEqual(['beta']);
  });

  it('while machines are split: one that only the other branch has is named, and a passkey can still be removed', async () => {
    const lock = await draw({
      ...known({ m_a: at('locked'), m_b: split([key(3)]) }),
      passkeys: [key(1), key(2), key(3, { state: 'apart', acceptedBy: ['m_b'] })],
    });
    expect(rows()[2]?.textContent).toContain('Not on every machine');
    expect(names('Opens')).toEqual(['betaHas different passkeys']);
    expect(removes()).toHaveLength(2);
    expect(screen.queryByRole('status')).toBeNull();
    for (const id of ['m_b', 'm_hidden']) {
      act(() => lock.show(known({ m_a: at('locked'), [id]: unread })));
      expect(screen.getByRole('status').textContent, id).toMatch(/may not be complete/);
    }
  });

  it('a machine left off the control plane list is named all the same', async () => {
    await draw({
      ...known({ m_a: at('locked'), m_hidden: at('locked', { behind: true }) }),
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

  it.each(['locked', 'offline'] as const)(
    'a machine that is behind and %s may still take it: named, and not called removed',
    async (stands) => {
      const lock = await draw({ ...two, ...known({ m_a: at('locked'), m_b: at('locked') }) });
      await openRemove();
      await press('Remove passkey');
      act(() =>
        lock.show({ passkeys: [key(2)], ...known({ m_a: at('locked'), m_b: at(stands, { behind: true }) }) }),
      );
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

describe('what the owner calls them', () => {
  const APPLE = Uint8Array.from(Buffer.from('fbfc3007154e4ecc8c0b6e020557d7bd', 'hex'));
  const MAC = Uint8Array.from(Buffer.from('b53976664885aa6bcebfe52262a439a2', 'hex'));
  const two = [
    key(1, { name: 'Family', aaguid: APPLE }),
    key(2, { name: 'Mac · Brave', aaguid: MAC, syncable: false }),
  ];
  const field = () => screen.getByRole('textbox', { name: 'Name' }) as HTMLInputElement;
  const type = (value: string) => act(async () => void fireEvent.change(field(), { target: { value } }));
  const save = () => button('Save');
  const openRename = async (name: string) => {
    await act(async () => button(`Rename ${name}`).click());
    await flush();
  };

  it('come first, and who keeps one second, unless the name says that', async () => {
    await draw({
      passkeys: [...two, key(3, { name: 'Apple Passwords', aaguid: APPLE }), key(4, { name: 'Old laptop' })],
    });
    const texts = rows().map((r) => r.textContent ?? '');
    expect(texts[0]).toMatch(/^FamilyApple Passwords · can sync · added /);
    expect(texts[1]).toMatch(/^Mac · BraveBrowser on a Mac · on one device · added /);
    expect(texts[2]).toMatch(/^Apple PasswordsCan sync · added /);
    expect(texts[3]).toMatch(/^Old laptopCan sync · added /);
    expect(screen.getByRole('button', { name: /^Remove Mac · Brave, added / })).toBeTruthy();
  });

  it('can be changed on the only passkey too, and by no browser that is locked', async () => {
    const lock = await draw({ passkeys: two.slice(0, 1) });
    expect(button('Rename Family')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();
    act(() => lock.show({ state: 'locked' }));
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('one touch gives it another, as it was tidied', async () => {
    const lock = await draw({ passkeys: two });
    await openRename('Family');
    expect(count(lock, 'look')).toBe(1);
    expect(field().value).toBe('Family');
    expect(save().disabled).toBe(true);
    await type('  Family   account ');
    await act(async () => save().click());
    await flush();
    expect(lock.calls.at(-1)?.args[0]).toEqual({ rename: key(1).credentialId, name: 'Family account' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a new one that no machine has yet says so', async () => {
    await draw({ pending: 'rename', passkeys: [key(1, { name: 'Family', state: 'renaming' })] });
    expect(rows()[0]?.textContent).toContain('FamilyNot renamed yet');
    expect(names('Waiting for')).toEqual(['alpha', 'beta']);
    expect(screen.queryByRole('button', { name: 'Rename Family' })).toBeNull();
  });

  it.each([
    ['mac · brave', 'Another passkey has this name.'],
    ['a#b', 'A name cannot have # or hidden characters in it.'],
    ['a\u202eb', 'A name cannot have # or hidden characters in it.'],
    ['\u3164', 'A name cannot have # or hidden characters in it.'],
    [
      'é'.repeat(33),
      'This name is too long: names can be at most 64 bytes, and some characters take several.',
    ],
  ])('%j is not taken', async (name, words) => {
    await draw({ passkeys: two });
    await openRename('Family');
    await type(name);
    expect(document.getElementById(field().getAttribute('aria-describedby') ?? '')?.textContent).toBe(words);
    expect(save().disabled).toBe(true);
  });

  it.each([
    ['declined', 'No passkey was used.'],
    ['lost', 'Another browser changed your passkeys first. Try again.'],
    [
      'pending',
      'An earlier change to Lock is still on its way to your machines. Try again once one is online.',
    ],
  ] as const)('%s: it keeps the old one, and the dialog says why', async (outcome, words) => {
    const lock = await draw({ passkeys: two });
    lock.answer('change', async () => outcome);
    await openRename('Family');
    await type('Work');
    await act(async () => save().click());
    await flush();
    expect(screen.getByRole('alert').textContent).toBe(words);
    expect(field().value).toBe('Work');
  });

  it('is not what the list calls one without a name', async () => {
    await draw({ passkeys: [key(1, { name: 'Family', aaguid: APPLE }), key(2, { aaguid: APPLE })] });
    await openRename('Family');
    await type('apple passwords');
    expect(screen.getByText('Another passkey has this name.')).toBeTruthy();
    expect(save().disabled).toBe(true);
  });

  it('waits until every machine reads names, and says for which', async () => {
    const lock = fakeLock({
      ...OPEN,
      passkeys: two,
      names: { waitsFor: ['m_a', 'm_b'], away: null },
    });
    showLocked(<PasskeyList />, lock, [machine('m_a', 'alpha'), machine('m_b', 'beta', { online: false })]);
    await flush();
    await openRename('Family');
    expect(names('Update these machines first.')).toEqual(['alpha']);
    expect(names('Waiting for')).toEqual(['beta']);
    expect(field().disabled).toBe(true);
    act(() => lock.show({ names: { waitsFor: [], away: 'offline' } }));
    expect(screen.getByRole('dialog').textContent).toContain('The machines that know the names are offline.');
    expect(field().disabled).toBe(true);
    act(() => lock.show({ names: { waitsFor: [], away: 'none' } }));
    expect(screen.getByRole('dialog').textContent).toContain(
      'In a browser that still shows them, verify a machine.',
    );
    expect(field().disabled).toBe(true);
    act(() => lock.show({ names: { waitsFor: [], away: null } }));
    expect(field().disabled).toBe(false);
  });

  it('removing one shows what a rename cannot alter, and what it was called first', async () => {
    const lock = await draw({ passkeys: [key(1, { name: 'Phone', was: 'Work Mac', aaguid: MAC }), key(2)] });
    await act(async () => screen.getByRole('button', { name: /^Remove Phone, added / }).click());
    expect(screen.getByRole('heading', { name: 'Remove Phone?' }).className).toMatch(
      /overflow-wrap:anywhere/,
    );
    const facts = screen.getByRole('alertdialog').textContent ?? '';
    expect(facts).toMatch(/Kept byBrowser on a MacAdded.*\d:\d\d.*WasWork MacCode/);
    await vi.waitFor(() => expect(screen.getByTestId('passkey-code').textContent).not.toBe(''));
    await press('Remove passkey');
    act(() => lock.show({ passkeys: [key(2)] }));
    expect(screen.getByRole('dialog').textContent).toMatch(/password manager\. It was added on .*\d:\d\d/);
  });
});

describe('adding one', () => {
  let phone: FakeAuthenticator;
  let create: Create;
  const options = {
    rp: { id: 'app.lem.test', name: 'Lem' },
    user: { id: new Uint8Array(32), name: 'Lem', displayName: 'Lem' },
  } as unknown as PublicKeyCredentialCreationOptions;

  beforeEach(() => {
    phone = new FakeAuthenticator();
    create = phone.create;
    vi.stubGlobal('navigator', {
      ...navigator,
      userAgentData: {},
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

  async function make() {
    await press('Create passkey');
    await vi.waitFor(() => expect(button('Use passkey').disabled).toBe(false));
  }

  it('one press makes it, and at the next a passkey that is there already signs for it', async () => {
    const lock = await openAdd();
    lock.answer('change', async () => {
      lock.show({ pending: 'add' });
      return 'done';
    });
    await make();
    expect(count(lock, 'change')).toBe(0);
    await press('Use passkey');
    expect(lock.calls.at(-1)?.args[0]).toMatchObject({ add: { credentialId: phone.credentialId } });
    // Signed is not taken.
    expect(screen.getByRole('heading', { name: 'Passkey not added yet' })).toBeTruthy();
    expect(names('Waiting for')).toEqual(['alpha', 'beta']);
    act(() => lock.show({ pending: null, passkeys: [key(1), key(2, { credentialId: phone.credentialId })] }));
    expect(screen.getByRole('heading', { name: 'Passkey added' })).toBeTruthy();
  });

  it('its name is there to change before a passkey signs for it', async () => {
    phone.aaguid = Uint8Array.from(Buffer.from('fbfc3007154e4ecc8c0b6e020557d7bd', 'hex'));
    const lock = await openAdd({ passkeys: [key(1, { name: 'Apple Passwords' })] });
    await press('Create passkey');
    const field = (await screen.findByRole('textbox', { name: 'Name' })) as HTMLInputElement;
    expect(count(lock, 'change')).toBe(0);
    expect(field.value).toBe('Apple Passwords 2');
    expect(document.activeElement).not.toBe(field);
    for (const value of ['', 'apple passwords']) {
      await act(async () => void fireEvent.change(field, { target: { value } }));
      expect(button('Use passkey').disabled).toBe(true);
    }
    await act(async () => void fireEvent.change(field, { target: { value: 'Family' } }));
    await press('Use passkey');
    expect(lock.calls.at(-1)?.args[0]).toMatchObject({
      add: { credentialId: phone.credentialId },
      name: 'Family',
    });
  });

  it('has no name where names cannot be given yet', async () => {
    const lock = await openAdd({ names: { waitsFor: [], away: 'offline' } });
    await make();
    expect(screen.queryByRole('textbox')).toBeNull();
    await press('Use passkey');
    expect(lock.calls.at(-1)?.args[0]).toMatchObject({ name: '' });
  });

  it.each([
    ['lost', async () => 'lost' as const],
    [
      'a failure nobody can place',
      async () => {
        throw new Error('gone');
      },
    ],
  ])('%s: it is left to Lock, once, what the password manager hears', async (_, change) => {
    const lock = await openAdd();
    lock.answer('change', change as never);
    await make();
    await press('Use passkey');
    cleanup();
    expect(count(lock, 'leave')).toBe(1);
  });

  it('a page that goes on elsewhere leaves it too', async () => {
    const lock = await openAdd();
    await make();
    cleanup();
    expect(lock.calls.at(-1)).toEqual({ what: 'leave', args: [phone.credentialId] });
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
    expect(screen.getByRole('alert').textContent).toBe('No passkey was created.');
    expect(count(lock, 'change')).toBe(0);
  });

  it('a device that has one already says to use another', async () => {
    await openAdd();
    create = async () => {
      throw new DOMException('there', 'InvalidStateError');
    };
    await press('Create passkey');
    await flush();
    expect(screen.getByRole('alert').textContent).toBe(ADD_TEXT.other);
  });

  it.each(['silent', 'none'] as const)(
    'no machine vouches for the list (%s): no passkey is offered',
    async (found) => {
      await openAdd({}, found);
      expect(screen.queryByRole('button', { name: 'Create passkey' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    },
  );

  it('there are eight: no passkey is offered', async () => {
    await openAdd({ passkeys: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => key(n)) });
    expect(screen.getByText(ADD_TEXT.full)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Create passkey' })).toBeNull();
  });
});
