// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { runOperation } from '@/api/operations';
import { flush } from '@/test-lock-screens';
import { list, machine, renderSignedIn } from '@/test-utils';
import { AccessDelivery } from './AccessDelivery';

vi.mock('@/api/operations', async (real) => ({
  ...(await real<typeof import('@/api/operations')>()),
  runOperation: vi.fn(async () => ({ ok: true })),
}));
const sent = vi.mocked(runOperation);
afterEach(() => {
  cleanup();
  sent.mockClear();
});

const grant = {
  id: 'mgr_1',
  resource: 'svc_1',
  grantee: { kind: 'network' as const },
  not_after: Date.now() + 86_400_000,
};

it.each([
  ['the person trusts', 1, {}],
  ['the person is signed in to for a while only', 0, { short_session: { ends_at: 2_000_000_000 } }],
])('access is renewed in a browser that %s: %s times', async (_, times, trust) => {
  const resources = vi.fn(async (id: string) => ({
    ...list(id, []),
    access_rev: 'r1',
    machine_grants: [grant],
  }));
  const session = { user: { id: 'u_1', issuer: 'https://id.example', name: 'Ada' }, notices: [], ...trust };
  renderSignedIn(<AccessDelivery />, {
    api: { machines: async () => ({ machines: [machine('m_b', 'devbox')] }), resources },
    lem: { session } as never,
  });
  await waitFor(() => expect(resources).toHaveBeenCalled());
  for (let i = 0; i < 20; i++) await flush();
  expect(sent).toHaveBeenCalledTimes(times);
});
