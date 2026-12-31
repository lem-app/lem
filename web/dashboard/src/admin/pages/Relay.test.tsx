// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { createClient, type Fetch } from '../api/client';
import type { Relay } from '../api/types';
import { ApiContext } from '../lib/resource';
import { TokenStore } from '../lib/token';
import { RelayPage } from './Relay';

const NOW = Date.UTC(2026, 11, 9, 12);
const GB = 1_000_000_000;

it('names what machines relay to each other apart from the other two', async () => {
  const relay: Relay = {
    now_ms: NOW,
    enabled: true,
    allowance_bytes: 7 * GB,
    shared_allowance_bytes: 7 * GB,
    machines_allowance_bytes: 5 * GB,
    budget_bytes: null,
    month: '2026-12',
    months: ['2026-12'],
    month_bytes: 6 * GB,
    month_shared_bytes: GB,
    month_machines_bytes: 2 * GB,
    projected_bytes: null,
    totals: [{ month: '2026-12', bytes: 6 * GB, users: 1 }],
    users: [
      {
        user_id: 'u_01JEAAAAAAAAAAAAAAAAAAAAAA',
        user_email: 'alice@example.org',
        pool: 'machines',
        bytes: 2 * GB,
        allowance_bytes: 5 * GB,
        overridden: false,
        share: 0.4,
      },
    ],
    users_truncated: false,
    live: { connections: 0, relay_only: 0 },
    meter: { state: 'ok', reason: '', last_report_ms: NOW, streams: [] },
  };
  const store = new TokenStore(null);
  store.set('tok');
  const fetch: Fetch = async () => new Response(JSON.stringify(relay), { status: 200 });
  render(
    <ApiContext.Provider value={createClient(fetch, store)}>
      <RelayPage />
    </ApiContext.Provider>,
  );
  expect((await screen.findByTestId('relay-month-pools')).textContent).toMatch(
    /3(\.\d+)? GB own machines, 1(\.\d+)? GB shared with them, 2(\.\d+)? GB between their machines/,
  );
  expect(screen.getByRole('cell', { name: 'Between their machines' })).toBeTruthy();
  expect(screen.getByText(/5(\.\d+)? GB between their machines/)).toBeTruthy();
});
