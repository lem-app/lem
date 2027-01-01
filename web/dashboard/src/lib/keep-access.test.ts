// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { expect, it, vi } from 'vitest';
import { runOperation } from '@/api/operations';
import type { HeldLink } from '@/api/types';
import { fakeLock } from '@/test-lock';
import { at, known, network } from '@/test-lock-screens';
import { fakeWorkspace, machine } from '@/test-utils';
import { endedIn, keepAccess } from './keep-access';

vi.mock('@/api/operations', async (real) => ({
  ...(await real<typeof import('@/api/operations')>()),
  runOperation: vi.fn(async () => ({ ok: true })),
}));

it.each([
  ['is kept', [], 1],
  ['that the list dropped during the press is not trusted again', ['m_b'], 0],
])('a machine %s', async (_, dropped, times) => {
  vi.mocked(runOperation).mockClear();
  const pinned = { keyVersion: 1, keyId: 'k' };
  const link: HeldLink = {
    id: 'mgr_1',
    host: { machine: 'm_b', key_version: 1, alg: 'Ed25519', key_id: 'k' },
    resource: 'svc_1',
    not_after: Date.now() + 86_400_000,
    name: 'SEALED',
    ended: true,
  };
  const lock = fakeLock({
    kept: 'known',
    state: 'open',
    ...known({ m_a: at('locked', { pinned, grants: [], links: [link] }), m_b: at('locked', { pinned }) }),
    network: network({ members: ['m_a', 'm_b'] }),
  });
  const [ended] = endedIn(lock.view);
  if (ended === undefined) throw new Error('nothing ended');
  lock.answer('taken', async () => lock.show({ network: network({ members: ['m_a'], dropped }) }));
  const machines = [machine('m_a', 'laptop'), machine('m_b', 'devbox')];
  const names = { link: async () => 'devbox/postgres' };
  const kept = keepAccess(
    {
      lem: { api: {}, signaling: {}, workspace: fakeWorkspace(), lock, names } as never,
      reloadMachine: async () => ({ access_rev: 'r1' }) as never,
      known: () => ({ lock: lock.view, machines, removed: new Set() }),
    },
    ended,
  );
  await (times === 0 ? expect(kept).rejects.toThrow() : kept);
  expect(runOperation).toHaveBeenCalledTimes(times);
});
