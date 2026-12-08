// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { LemContext, type Lem } from '@/app-context';
import { HttpApi, type Api } from '@/api/client';
import type { RelayUsageResponse } from '@/api/types';
import { RelayUsage, relayPools, relayUsageText, useRelayUsage } from './RelayUsage';

const DEC1 = Date.UTC(2026, 11, 1);

function Probe() {
  const u = useRelayUsage();
  return u === null ? null : <RelayUsage usage={u} />;
}

function renderWith(relayUsage: () => Promise<RelayUsageResponse | null>) {
  const lem = { api: { relayUsage } as unknown as Api } as unknown as Lem;
  return render(
    <LemContext.Provider value={lem}>
      <Probe />
    </LemContext.Provider>,
  );
}

afterEach(cleanup);

describe('the relay allowance lines (ADR-0006 Appendix C, ADR-0015 §8.4)', () => {
  it('says what was used of each pool, by name', () => {
    expect(relayUsageText('own', { used: 3_250_000_000, allowance: 20_000_000_000 }, DEC1)).toEqual({
      text: 'Your machines: 3.2 of 20 GB',
      exhausted: false,
    });
    expect(relayUsageText('shared', { used: 0, allowance: 20_000_000_000 }, DEC1).text).toBe(
      'Shared with you: 0 of 20 GB',
    );
  });

  it('says plainly which pool is used up, and until when', () => {
    expect(relayUsageText('shared', { used: 20_000_000_000, allowance: 20_000_000_000 }, DEC1)).toEqual({
      text: 'Shared with you: relay allowance used up. Direct only until 1 December.',
      exhausted: true,
    });
    expect(relayUsageText('own', { used: 21_000_000_000, allowance: 20_000_000_000 }, DEC1).text).toBe(
      'Your machines: relay allowance used up. Direct only until 1 December.',
    );
  });

  it('lists the pools present, own first', () => {
    const own = { used: 1, allowance: 2 };
    const shared = { used: 3, allowance: 4 };
    expect(relayPools({ shared, own, resets_at: DEC1 })).toEqual([
      ['own', own],
      ['shared', shared],
    ]);
    expect(relayPools({ shared, resets_at: DEC1 })).toEqual([['shared', shared]]);
  });

  it('renders a line and a bar per pool, a warning for the one used up only, and nothing without an allowance', async () => {
    renderWith(async () => ({
      own: { used: 1_000_000_000, allowance: 20_000_000_000 },
      shared: { used: 21_000_000_000, allowance: 20_000_000_000 },
      resets_at: DEC1,
    }));
    expect((await screen.findByTestId('relay-usage-own')).textContent).toBe('Your machines: 1 of 20 GB.');
    const own = screen.getByRole('progressbar', { name: 'Relay used: your machines' });
    expect(own.getAttribute('aria-valuenow')).toBe('1000000000');
    expect(own.getAttribute('aria-valuetext')).toBe('1 of 20 GB');
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('status').textContent).toContain('Shared with you: relay allowance used up.');
    expect(
      screen.getByRole('progressbar', { name: 'Relay used: shared with you' }).getAttribute('aria-valuenow'),
    ).toBe('20000000000');
    expect(screen.getByTestId('relay-resets').textContent).toBe('Resets 1 December.');
    cleanup();
    renderWith(async () => ({ shared: { used: 0, allowance: 5_000_000_000 }, resets_at: DEC1 }));
    expect((await screen.findByTestId('relay-usage-shared')).textContent).toBe('Shared with you: 0 of 5 GB.');
    expect(screen.queryByTestId('relay-usage-own')).toBeNull();
    cleanup();
    let asked = false;
    const { container } = renderWith(async () => {
      asked = true;
      return null;
    });
    await waitFor(() => expect(asked).toBe(true));
    expect(container.innerHTML).toBe('');
  });

  it('the client reads not_found as no allowance', async () => {
    const api = new HttpApi(
      async () =>
        new Response(
          JSON.stringify({ type: 'about:blank', title: 'Not found', status: 404, code: 'not_found' }),
          {
            status: 404,
          },
        ),
    ).forUser('u_1', () => {});
    expect(await api.relayUsage()).toBeNull();
  });
});
