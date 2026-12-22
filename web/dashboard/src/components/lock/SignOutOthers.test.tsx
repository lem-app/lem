// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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

beforeEach(armedPage);
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function open(outcome: Outcome, after: Partial<LockView> = {}, logout = async () => {}) {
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
  renderSignedIn(<SignOutOthersDialog close={() => {}} onEnded={() => {}} />, {
    api: {
      machines: async () => ({ machines: [ALPHA, BETA] }),
      resources: async (id: string) => list(id, []),
      logoutOthers,
    },
    lem: { lock },
  });
  await flush();
  return { lock, order };
}
const title = () => screen.getByRole('heading').textContent;

it('the Change first, then the sign-ins', async () => {
  const { order } = await open('done');
  await press('Sign out others');
  await flush();
  expect(order).toEqual(['{"signOut":true}', 'logout']);
  expect(title()).toBe('Other browsers locked out');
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
  expect(title()).toBe('Not taken by any machine yet');
  expect(screen.getByText(/^They may still open/).textContent).toBe('They may still open alpha and beta.');
  act(() => lock.show({ pending: null, ...known({ m_a: at('locked'), m_b: at('behind') }) }));
  expect(title()).toBe('Not everywhere yet');
  expect(screen.getByText(/^They may still open/).textContent).toBe('They may still open beta.');
  // Silent: its last word is from before.
  act(() => lock.show(known({ m_a: at('locked'), m_b: at('locked', false) })));
  expect(title()).toBe('Not everywhere yet');
  act(() => lock.show(known({ m_a: at('locked'), m_b: at('locked') })));
  expect(title()).toBe('Other browsers locked out');
});

it.each(['never', 'unlocked', 'other', 'fork', 'joining', 'key', 'unknown', 'unwritable'] as const)(
  'a machine that is %s: the others are not locked out of it',
  async (stands) => {
    const { lock } = await open('done');
    await press('Sign out others');
    await flush();
    act(() => lock.show(known({ m_a: at('locked'), m_b: at(stands) })));
    expect(title()).toBe('Not everywhere yet');
    expect(screen.getByText(/^They may still open/).textContent).toBe('They may still open beta.');
  },
);

it('a press before the button is armed signs nothing', async () => {
  const { order } = await open('done');
  await early('Sign out others');
  expect(order).toEqual([]);
});

it('overtaken by another browser: it says nobody was locked out', async () => {
  const { lock } = await open('done');
  await press('Sign out others');
  act(() => lock.show({ lost: 'signOut' }));
  expect(title()).toBe('Other browsers not locked out');
});

it('the control plane fails its part: said, and tried again without another touch', async () => {
  let fail = true;
  const { order } = await open('done', {}, async () => {
    if (fail) throw new Error('500');
  });
  await press('Sign out others');
  await flush();
  expect(screen.getByRole('alert').textContent).toMatch(/still signed in/);
  expect(document.body.textContent).toContain('They need a passkey from now on.');
  expect(document.body.textContent).not.toMatch(/need a sign-in/);
  fail = false;
  await act(async () => button('Try again').click());
  await flush();
  expect(order).toEqual(['{"signOut":true}', 'logout', 'logout']);
  expect(screen.queryByRole('alert')).toBeNull();
});
