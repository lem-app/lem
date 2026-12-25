// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HomePage } from '@/components/pages/HomePage';
import { ARM_MS } from '@/lib/arming';
import type { LockView, Outcome, Passkeys } from '@/lock/keeper';
import { fakeLock } from '@/test-lock';
import { at as at_, split } from '@/test-lock-screens';
import { list, machine, renderSignedIn } from '@/test-utils';
import { SPLIT_TEXT } from './SplitNotice';
import { DAY, REMIND, Reminder, reminderText, UnlockHere } from './Reminder';

const NOW = new Date(2026, 5, 10, 9, 0, 0).getTime();
const HOUR = DAY / 24;
const at = (ms: number) => Math.floor((NOW + ms) / 1000);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const pass = (left: number, over: Partial<LockView> = {}): Partial<LockView> => ({
  state: 'open',
  until: at(left),
  checked: true,
  ...over,
});

async function show(
  first: Partial<LockView>,
  session: object = {},
  lock = fakeLock(first),
  page = <UnlockHere />,
) {
  const ui = (
    <>
      <Reminder />
      {page}
    </>
  );
  const r = renderSignedIn(ui, {
    api: {
      machines: async () => ({ machines: [machine('m_1', 'studio')] }),
      resources: async (id: string) => list(id, []),
    } as never,
    lem: {
      lock,
      session: {
        user: { id: 'u_1', issuer: 'https://id.example', name: 'Ada' },
        notices: [],
        ...session,
      } as never,
    },
  });
  await act(() => vi.advanceTimersByTimeAsync(0));
  return { ...r, lock };
}

const row = () => screen.queryByText(/^Passkey due by/)?.textContent ?? null;
const button = () => {
  const b = document.querySelector<HTMLElement>('[data-arm="unlock-again"]');
  if (b === null) throw new Error('no Unlock');
  return b;
};
const card = () => screen.queryByTestId('unlock-card');
const armed = () => act(() => vi.advanceTimersByTimeAsync(ARM_MS + 100));
const press = async () => {
  fireEvent.pointerDown(button());
  fireEvent.click(button(), { detail: 1 });
  await act(() => vi.advanceTimersByTimeAsync(0));
};
const calls = (lock: ReturnType<typeof fakeLock>, what: string) => lock.calls.filter((c) => c.what === what);

describe('when it shows', () => {
  it('is not there in a browser the person does not trust, whose unlock is always about to end', async () => {
    await show(pass(12 * HOUR, { trusted: false }));
    expect(row()).toBeNull();
    cleanup();
    await show(pass(12 * HOUR));
    expect(row()).not.toBeNull();
  });

  it('from three days before the end to the end, a weekday and then a time', () => {
    const end = NOW / 1000;
    const text = (left: number) => reminderText(end, NOW - left);
    const day = new Date(NOW).toLocaleDateString(undefined, { weekday: 'short' });
    const time = new Date(NOW).toLocaleTimeString(undefined, { timeStyle: 'short' });
    expect(text(REMIND + 1)).toBeNull();
    expect(text(REMIND)).toBe(`Passkey due by ${day}`);
    expect(text(DAY)).toBe(`Passkey due by ${day}`);
    expect(text(DAY - 1)).toBe(`Passkey due by ${time}`);
    expect(text(1)).toBe(`Passkey due by ${time}`);
    expect(text(0)).toBeNull();
    expect(reminderText(null, NOW)).toBeNull();
  });

  it('comes, changes and goes by itself at each boundary', async () => {
    await show(pass(REMIND + 5000));
    expect(row()).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(5001));
    const day = row();
    expect(day).not.toBeNull();
    // An act() lets React draw, and so set the next timer, only at its end.
    const hours = async (n: number) => {
      for (let i = 0; i < n; i++) await act(() => vi.advanceTimersByTimeAsync(HOUR));
    };
    await hours(47);
    expect(row()).toBe(day);
    await hours(1);
    expect(row()).not.toBeNull();
    expect(row()).not.toBe(day);
    await hours(23);
    expect(row()).not.toBeNull();
    await hours(1);
    expect(row()).toBeNull();
  });

  it('is gone when a computer that slept past the end wakes', async () => {
    await show(pass(HOUR));
    expect(row()).not.toBeNull();
    vi.setSystemTime(NOW + 2 * HOUR);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(row()).toBeNull();
  });

  it('is gone the moment the pass is renewed, here or in another tab, and with Lock off', async () => {
    const { lock } = await show(pass(HOUR));
    act(() => lock.show({ until: at(30 * DAY) }));
    expect(row()).toBeNull();
    act(() => lock.show({ until: at(HOUR) }));
    expect(row()).not.toBeNull();
    act(() => lock.show({ state: 'locked' }));
    expect(row()).toBeNull();
    act(() => lock.show({ state: 'off' }));
    expect(row()).toBeNull();
  });
});

describe('a control plane that lies about the end', () => {
  // Under every name a session might carry it.
  const lies = { lock: false, now: NOW / 1000 + 400 * 86400, lock_until: 1, pass_ended: true };

  it('cannot make it go, come or change', async () => {
    await show(pass(2 * DAY));
    const honest = row();
    expect(honest).not.toBeNull();
    cleanup();
    await show(pass(2 * DAY), lies);
    expect(row()).toBe(honest);
    cleanup();
    await show(pass(20 * DAY), lies);
    expect(row()).toBeNull();
  });
});

describe('on Home', () => {
  it('asks whether the person changed accounts, and offers no try that cannot work', async () => {
    await show({ account: true }, {}, undefined, <HomePage />);
    expect(screen.getByTestId('account-card')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('tells of a split', async () => {
    await show(
      pass(20 * DAY, {
        machines: new Map([
          ['m_1', split([])],
          ['m_2', at_('locked')],
        ]),
      }),
      {},
      undefined,
      <HomePage />,
    );
    expect(screen.getByText(SPLIT_TEXT.title)).toBeTruthy();
  });

  it('is there with an end that is near, alone, and never beside the card', async () => {
    const { lock } = await show(pass(HOUR), {}, undefined, <HomePage />);
    expect(row()).not.toBeNull();
    expect(card()).toBeNull();
    act(() => lock.show({ state: 'locked', until: null }));
    expect(row()).toBeNull();
    expect(screen.getAllByTestId('unlock-card')).toHaveLength(1);
  });
});

describe('every passkey lost, from the reminder', () => {
  it('stays when the pass ends under it, until the person goes back', async () => {
    const { lock } = await show(pass(HOUR), {}, undefined, <HomePage />);
    lock.answer('unlock', async () => 'declined');
    await armed();
    await press();
    fireEvent.click(screen.getByRole('button', { name: 'I lost my passkeys' }));
    expect(screen.getByTestId('all-lost')).toBeTruthy();
    act(() => lock.show({ state: 'locked', until: null }));
    expect(screen.getByTestId('all-lost')).toBeTruthy();
    expect(within(screen.getByRole('dialog')).queryByTestId('unlock-card')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(within(screen.getByRole('dialog')).getByTestId('unlock-card')).toBeTruthy();
    expect(document.activeElement?.textContent).toContain('Use passkey');
  });

  it('stays at its last step once every machine is off, until the person closes it', async () => {
    const { lock } = await show(pass(HOUR));
    lock.answer('unlock', async () => 'declined');
    await armed();
    await press();
    fireEvent.click(screen.getByRole('button', { name: 'I lost my passkeys' }));
    act(() => lock.show({ state: 'off', until: null }));
    expect(screen.getByTestId('all-lost').textContent).toContain('In Settings, turn on Lock again.');
    expect(screen.getByTestId('may-turn-on').textContent).toContain('You can turn on Lock again now.');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('closes when the pass is renewed elsewhere, and does not come back by itself', async () => {
    const then = { state: 'open', until: at(30 * DAY) } as const;
    const { lock } = await show(pass(HOUR));
    lock.answer('unlock', async () => 'declined');
    await armed();
    await press();
    fireEvent.click(screen.getByRole('button', { name: 'I lost my passkeys' }));
    expect(screen.getByTestId('all-lost')).toBeTruthy();
    act(() => lock.show(then));
    expect(screen.queryByTestId('all-lost')).toBeNull();
    act(() => lock.show({ state: 'locked', until: null }));
    expect(screen.queryByTestId('all-lost')).toBeNull();
    expect(card()).not.toBeNull();
  });

  it('is not offered where withheld reports kept the passkey from being asked for', async () => {
    const lock = fakeLock(pass(HOUR, { checked: false }));
    lock.answer('unlock', async () => 'no-machine');
    await show({}, {}, lock);
    await armed();
    await press();
    expect(card()).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'I lost my passkeys' })).toBeNull();
  });
});

describe('Unlock', () => {
  it('asks for the passkey at once on an armed press, once, and never by itself', async () => {
    const { lock } = await show(pass(HOUR));
    await press();
    expect(calls(lock, 'unlock'), 'a press before the row had been on screen').toHaveLength(0);
    await armed();
    expect(calls(lock, 'unlock')).toHaveLength(0);
    let end: (o: Outcome) => void = () => {};
    lock.answer('unlock', () => new Promise<Outcome>((r) => (end = r)));
    await press();
    expect(calls(lock, 'unlock')).toHaveLength(1);
    await armed();
    await press();
    expect(calls(lock, 'unlock'), 'a second dialog over the first').toHaveLength(1);
    await act(async () => end('done'));
    act(() => lock.show({ until: at(30 * DAY) }));
    expect(row()).toBeNull();
    expect(card()).toBeNull();
  });

  it('takes no press while the machines are being asked', async () => {
    const { lock } = await show(pass(HOUR, { checked: false, asking: true }));
    await armed();
    expect(calls(lock, 'look')).toHaveLength(1);
    expect(calls(lock, 'look')[0]?.args[0]).toMatchObject([{ machine_id: 'm_1' }]);
    await press();
    expect(calls(lock, 'unlock')).toHaveLength(0);
    act(() => lock.show({ checked: true }));
    await armed();
    await press();
    expect(calls(lock, 'unlock')).toHaveLength(1);
    expect(calls(lock, 'look')).toHaveLength(1);
  });

  it('asks again with every reading of the list until one has answered', async () => {
    const { lock, store } = await show(pass(HOUR, { checked: false }));
    expect(calls(lock, 'look')).toHaveLength(1);
    await act(async () => void (await store.reload()));
    expect(calls(lock, 'look')).toHaveLength(2);
    act(() => lock.show({ checked: true }));
    await act(async () => void (await store.reload()));
    expect(calls(lock, 'look')).toHaveLength(2);
  });

  it('asks nobody where the list could not be read', async () => {
    const lock = fakeLock(pass(HOUR, { checked: false }));
    renderSignedIn(<Reminder />, {
      api: {
        machines: async () => {
          throw new Error('down');
        },
      } as never,
      lem: { lock },
    });
    await armed();
    expect(row()).not.toBeNull();
    expect(calls(lock, 'look')).toHaveLength(0);
  });

  it('asks no machine while there is nothing to remind of', async () => {
    const { lock } = await show(pass(20 * DAY, { checked: false }));
    await armed();
    expect(lock.calls).toHaveLength(0);
  });

  it.each([
    ['declined', 'No passkey was used.'],
    ['other-passkey', 'That passkey is for a different lock. Try again.'],
  ] as const)('shows the card in a dialog when the try ends with %s', async (why, words) => {
    const { lock } = await show(pass(HOUR));
    lock.answer('unlock', async () => why);
    await armed();
    await press();
    expect(within(screen.getByRole('dialog')).getByRole('alert').textContent).toContain(words);
    // Unlocked after all, from the card: nothing of the failed try is left.
    act(() => lock.show({ until: at(30 * DAY) }));
    expect(card()).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows the card too when the core throws, and shows none of its text', async () => {
    const { lock } = await show(pass(HOUR));
    lock.answer('unlock', async () => {
      throw new Error('from elsewhere');
    });
    await armed();
    await press();
    expect(card()?.textContent).toContain('That did not work.');
    expect(document.body.textContent).not.toContain('from elsewhere');
  });

  it('closes the browser’s dialog when the page is left', async () => {
    const get = vi.fn<(o: CredentialRequestOptions) => Promise<null>>(() => new Promise(() => {}));
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator) as object, { credentials: { get } }));
    const { lock, unmount } = await show(pass(HOUR));
    lock.answer('unlock', async (k: Pick<Passkeys, 'touch'>) => {
      await k.touch({ challenge: new Uint8Array(32) });
      return 'done';
    });
    await armed();
    await press();
    const signal = get.mock.calls[0]?.[0].signal;
    expect(signal?.aborted).toBe(false);
    unmount();
    expect(signal?.aborted).toBe(true);
  });
});
