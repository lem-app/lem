// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LockView, Outcome } from '@/lock/keeper';
import { fakeLock } from '@/test-lock';
import { ALPHA, armedPage, at, BETA, button, flush, known, press } from '@/test-lock-screens';
import { list, renderSignedIn } from '@/test-utils';
import { SignOutOthersDialog } from './SignOutOthers';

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
  expect(title()).toBe('Waiting for a machine');
  act(() => lock.show({ pending: null, ...known({ m_a: at('locked'), m_b: at('behind') }) }));
  expect(title()).toBe('Not everywhere yet');
  expect(screen.getByText(/^They may still open/).textContent).toBe('They may still open beta.');
  // Silent: its last word is from before.
  act(() => lock.show(known({ m_a: at('locked'), m_b: at('locked', false) })));
  expect(title()).toBe('Not everywhere yet');
  act(() => lock.show(known({ m_a: at('locked'), m_b: at('locked') })));
  expect(title()).toBe('Other browsers locked out');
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
  fail = false;
  await act(async () => button('Try again').click());
  await flush();
  expect(order).toEqual(['{"signOut":true}', 'logout', 'logout']);
  expect(screen.queryByRole('alert')).toBeNull();
});
