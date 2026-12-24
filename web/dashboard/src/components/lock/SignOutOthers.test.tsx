// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProblemError } from '@/api/client';
import type { MeResponse } from '@/api/types';
import { leavePage } from '@/lib/sharing';
import type { LockView, Outcome } from '@/lock/keeper';
import { fakeLock } from '@/test-lock';
import { ALPHA, armedPage, at, BETA, button, flush, known, press } from '@/test-lock-screens';
import { list, renderSignedIn } from '@/test-utils';
import { SignOutOthersDialog } from './SignOutOthers';

// Pressed as it comes on screen.
async function early(name: string): Promise<void> {
  await act(async () => {
    fireEvent.pointerDown(button(name));
    fireEvent.click(button(name), { detail: 1 });
  });
  await flush();
}

const recent = (step_up_fresh: boolean) => ({ step_up_fresh }) as MeResponse;

beforeEach(armedPage);
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function open(
  outcome: Outcome,
  after: Partial<LockView> = {},
  logout = async () => {},
  me: () => Promise<MeResponse | null> = async () => recent(true),
  close = () => {},
) {
  const lock = fakeLock({ state: 'open', ...known({ m_a: at('locked'), m_b: at('locked') }) });
  const order: string[] = [];
  lock.answer('change', async (c) => {
    order.push(JSON.stringify(c));
    lock.show(after);
    return outcome;
  });
  const logoutOthers = vi.fn(async () => {
    order.push('logout');
    await logout();
  });
  renderSignedIn(<SignOutOthersDialog close={close} onEnded={() => {}} />, {
    api: {
      machines: async () => ({ machines: [ALPHA, BETA] }),
      resources: async (id: string) => list(id, []),
      logoutOthers,
      me,
    },
    lem: { lock },
  });
  await flush();
  return { lock, order };
}
const names = () =>
  within(screen.getByRole('list', { name: 'May still open' }))
    .getAllByRole('listitem')
    .map((li) => li.textContent);
const title = () => screen.getByRole('heading').textContent;

it('the Change first, then the sign-ins', async () => {
  const { order } = await open('done');
  await press('Sign out others');
  await flush();
  expect(order).toEqual(['{"signOut":true}', 'logout']);
  expect(title()).toBe('Other browsers need your passkey again');
});

it('no Change signed: nobody is signed out', async () => {
  const { order } = await open('declined');
  await press('Sign out others');
  await flush();
  expect(order).toEqual(['{"signOut":true}']);
  expect(screen.getByRole('alert').textContent).toBe('No passkey was used.');
});

it('a machine that has not taken it is named, not called locked out', async () => {
  const { lock } = await open('done', { pending: 'signOut' });
  await press('Sign out others');
  await flush();
  expect(title()).toBe('Waiting for your machines');
  expect(names()).toEqual(['alpha', 'beta']);
  act(() =>
    lock.show({ pending: null, ...known({ m_a: at('locked'), m_b: at('locked', { behind: true }) }) }),
  );
  expect(title()).toBe('Not everywhere yet');
  expect(names()).toEqual(['beta']);
  // Silent: its last word is from before.
  act(() => lock.show(known({ m_a: at('locked'), m_b: at('offline', { behind: true }) })));
  expect(title()).toBe('Not everywhere yet');
  act(() => lock.show(known({ m_a: at('locked'), m_b: at('locked') })));
  expect(title()).toBe('Other browsers need your passkey again');
});

it('a machine that is not locked: the others are not locked out of it', async () => {
  const { lock } = await open('done');
  await press('Sign out others');
  await flush();
  act(() => lock.show(known({ m_a: at('locked'), m_b: at('unlocked', { off: true }) })));
  expect(title()).toBe('Not everywhere yet');
  expect(names()).toEqual(['beta']);
  act(() => lock.show(known({ m_a: at('locked'), m_b: at('offline', { off: true }) })));
  expect(names()).toEqual(['beta']);
});

it('what this browser keeps can no longer be read: nobody is called locked out', async () => {
  const { lock } = await open('done');
  await press('Sign out others');
  await flush();
  act(() => lock.show({ kept: 'unreadable', state: 'off', passkeys: [], machines: new Map() }));
  expect(title()).toBe('Lock could not be checked');
});

it('a press before the button is armed signs nothing', async () => {
  const { order } = await open('done');
  await early('Sign out others');
  expect(order).toEqual([]);
});

it('no recent sign-in: it is asked for before any passkey, and leads back to Settings', async () => {
  const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
  const { order } = await open('done', {}, undefined, async () => recent(false));
  expect(title()).toBe('Sign in again first');
  expect(screen.queryByRole('button', { name: 'Sign out others' })).toBeNull();
  await act(async () => button('Sign in again').click());
  expect(to).toHaveBeenCalledWith('/auth/step-up?return_to=%2Fsettings%2Fsecurity');
  expect(order).toEqual([]);
});

it('a dialog left open asks again whether the sign-in is recent', async () => {
  let fresh = true;
  await open('done', {}, undefined, async () => recent(fresh));
  expect(title()).toBe('Sign out other browsers?');
  fresh = false;
  await act(async () => void vi.advanceTimersByTime(60_000));
  await flush();
  expect(title()).toBe('Sign in again first');
});

it('the control plane does not say how recent the sign-in is: the Change is made all the same', async () => {
  const { order } = await open('done', {}, undefined, async () => {
    throw new Error('500');
  });
  await press('Sign out others');
  await flush();
  expect(order[0]).toBe('{"signOut":true}');
});

it('the sign-in went stale at the touch: a sign-in is offered, not the same call again', async () => {
  const to = vi.spyOn(leavePage, 'to').mockImplementation(() => {});
  const problem = { type: 'about:blank', title: 'x', status: 401, code: 'reauth_required' } as const;
  await open('done', {}, async () => {
    throw new ProblemError(problem);
  });
  await press('Sign out others');
  await flush();
  expect(screen.getByRole('alert').textContent).toMatch(/still signed in/);
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  await act(async () => button('Sign in again').click());
  expect(to).toHaveBeenCalledTimes(1);
});

it('overtaken by another browser: it says nobody was locked out', async () => {
  const { lock } = await open('done');
  await press('Sign out others');
  act(() => lock.show({ lost: 'signOut' }));
  expect(title()).toBe('Other browsers do not need your passkey yet');
});

it('the control plane fails its part: said, and tried again without another touch', async () => {
  let fail = true;
  const { order } = await open('done', {}, async () => {
    if (fail) throw new Error('500');
  });
  await press('Sign out others');
  await flush();
  expect(screen.getByRole('alert').textContent).toMatch(/still signed in/);
  expect(document.body.textContent).toContain('They cannot open your machines without it.');
  expect(document.body.textContent).not.toMatch(/sign-ins have ended/);
  fail = false;
  await act(async () => button('Try again').click());
  await flush();
  expect(order).toEqual(['{"signOut":true}', 'logout', 'logout']);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('not left while the sign-ins are still ending, so a failure is always seen', async () => {
  let fail = () => {};
  const close = vi.fn();
  const running = () => new Promise<void>((_, no) => (fail = () => no(new Error('500'))));
  await open('done', {}, running, undefined, close);
  await press('Sign out others');
  await flush();
  expect(document.body.textContent).toContain('Ending their sign-ins…');
  await act(async () => button('Done').click());
  fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
  expect(close).not.toHaveBeenCalled();
  await act(async () => fail());
  await flush();
  expect(screen.getByRole('alert').textContent).toMatch(/still signed in/);
  fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
  expect(close).toHaveBeenCalledTimes(1);
  await act(async () => button('Done').click());
  expect(close).toHaveBeenCalledTimes(2);
});
