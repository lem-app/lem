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
import { RelayUsage, relayUsageText, useRelayUsage } from './RelayUsage';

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

describe('the relay allowance line (ADR-0006 Appendix C)', () => {
  it('says what was used of the allowance, and when it resets', () => {
    expect(relayUsageText({ used: 3_250_000_000, allowance: 20_000_000_000, resets_at: DEC1 })).toEqual({
      text: 'Relay this month: 3.2 of 20 GB, resets 1 December',
      exhausted: false,
    });
    expect(relayUsageText({ used: 0, allowance: 20_000_000_000, resets_at: DEC1 }).text).toBe(
      'Relay this month: 0 of 20 GB, resets 1 December',
    );
  });

  it('says plainly when it is used up', () => {
    expect(relayUsageText({ used: 20_000_000_000, allowance: 20_000_000_000, resets_at: DEC1 })).toEqual({
      text: 'Direct only: relay allowance used up. It resets 1 December.',
      exhausted: true,
    });
  });

  it('renders the line and a bar, a warning when used up, and nothing without an allowance', async () => {
    renderWith(async () => ({ used: 1_000_000_000, allowance: 20_000_000_000, resets_at: DEC1 }));
    expect((await screen.findByTestId('relay-usage')).textContent).toBe(
      'Relay this month: 1 of 20 GB, resets 1 December.',
    );
    const bar = screen.getByRole('progressbar', { name: 'Relay allowance used' });
    expect(bar.getAttribute('aria-valuenow')).toBe('1000000000');
    expect(bar.getAttribute('aria-valuetext')).toBe('1 of 20 GB');
    cleanup();
    renderWith(async () => ({ used: 21_000_000_000, allowance: 20_000_000_000, resets_at: DEC1 }));
    expect((await screen.findByRole('status')).textContent).toContain(
      'Direct only: relay allowance used up.',
    );
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('20000000000');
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
