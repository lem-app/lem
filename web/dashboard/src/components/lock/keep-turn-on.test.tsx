// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The shares that end, in the dialog that ends them.

import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Api } from '@/api/client';
import { runOperation, type OperationOutcome } from '@/api/operations';
import { SharingStore } from '@/lib/share-store';
import type { Lock } from '@/lock/keeper';
import { fakeLock } from '@/test-lock';
import { ALPHA, armedPage, at, BETA, button, count, flush, known, press } from '@/test-lock-screens';
import { share, shareN } from '@/test-sharing';
import { list, renderSignedIn } from '@/test-utils';
import { TurnOn } from './TurnOn';

vi.mock('@/api/operations', async (original) => ({
  ...(await original<typeof import('@/api/operations')>()),
  runOperation: vi.fn(),
}));
const proven = vi.mocked(runOperation);

beforeEach(() => {
  armedPage();
  proven.mockReset();
  proven.mockResolvedValue({ ok: true } as OperationOutcome);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const end = Date.now() + 3 * 86400_000;
const given = { state: 'active', not_after: end } as const;
const bob = share({ ...given, machine_id: 'm_a', grantee_id: 'u_bob', grantee_name: 'Bob' });
// On a machine that did not answer.
const eve = shareN(2, { ...given, machine_id: 'm_b', grantee_id: 'u_eve', grantee_name: 'Eve' });

async function open(outcome: Awaited<ReturnType<Lock['turnOn']>>, owned = [bob, eve]) {
  const lock = fakeLock(known({ m_a: at('unlocked') }));
  const waiting: (() => void)[] = [];
  lock.answer('turnOn', async () => outcome);
  lock.answer('taken', () => {
    const held = { id: bob.id, resource: bob.resource, grantee: 'u_bob', role: bob.role, notAfter: end };
    lock.show({
      state: 'open',
      kept: 'known',
      ...known({ m_a: { ...at('locked'), shares: [{ ...held, held: false, ended: true }] } }),
    });
    return new Promise<void>((r) => waiting.push(r));
  });
  const api = {
    machines: async () => ({ machines: [ALPHA, BETA] }),
    resources: async (id: string) => list(id, []),
    shares: async () => ({ shares: owned }),
  } as unknown as Partial<Api>;
  const sharing = new SharingStore(api as Api, { on: true });
  await sharing.refresh('owned');
  renderSignedIn(<TurnOn />, { api, sharing, lem: { lock } });
  await flush();
  fireEvent.click(button('Turn on Lock'));
  await flush();
  return { lock, answer: () => act(async () => waiting.forEach((r) => r())) };
}

it('names the shares that end where a machine answered, and gives again what was ticked once Lock is on', async () => {
  const { answer } = await open({ locked: ['m_a'], notLocked: ['m_b'] });
  expect(screen.getAllByRole('checkbox')).toHaveLength(1);
  fireEvent.click(screen.getByRole('checkbox', { name: /Bob/ }));
  await press('Create passkey');
  await flush();
  expect(proven).not.toHaveBeenCalled();
  expect(button('Done').disabled).toBe(true);
  await answer();
  await flush();
  expect(proven).toHaveBeenCalledTimes(1);
  expect(screen.getByText('Shared again')).toBeTruthy();
  expect(button('Done').disabled).toBe(false);
});

it('nothing is given where Lock did not come on', async () => {
  const { lock, answer } = await open('declined');
  fireEvent.click(screen.getByRole('checkbox', { name: /Bob/ }));
  await press('Create passkey');
  await flush();
  // Every machine that was asked says yes: what holds the grant back is the outcome alone.
  await answer();
  await flush();
  expect(screen.getByRole('dialog', { name: 'Lock is not on' })).toBeTruthy();
  expect(count(lock, 'taken')).toBe(0);
  expect(proven).not.toHaveBeenCalled();
  expect(screen.queryByRole('checkbox')).toBeNull();
});

it('says that every share ends, though the list of them is empty', async () => {
  await open('declined', []);
  expect(screen.queryByTestId('keep-shares')).toBeNull();
  expect(screen.getByRole('dialog').textContent).toContain('Every share ends');
});

it.each([
  ['from after it locked', true],
  ['from before', false],
])('what a machine told of its shares %s decides whether it is asked again', async (_, ended) => {
  const { lock, answer } = await open('declined');
  fireEvent.click(screen.getByRole('checkbox', { name: /Bob/ }));
  const held = { id: bob.id, resource: bob.resource, grantee: 'u_bob', role: bob.role, notAfter: end };
  lock.answer('turnOn', async () => {
    const machine = { ...at('locked'), shares: [{ ...held, held: false, ended }] };
    lock.show({ state: 'open', kept: 'known', ...known({ m_a: machine }) });
    return { locked: ['m_a'], notLocked: ['m_b'] };
  });
  await press('Create passkey');
  await flush();
  if (!ended) await answer();
  await flush();
  expect(screen.getByText('Shared again')).toBeTruthy();
  expect(proven).toHaveBeenCalledTimes(1);
  expect(count(lock, 'taken')).toBe(ended ? 0 : 1);
});
