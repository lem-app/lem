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
import { decodeHttp, SCHEMA } from '@/api/wire';
import { validateText, type WireContract } from '@lem/runtime/lem-wire.js';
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

  it('version skew: either side of a deploy shows nothing until reload, never NaN', async () => {
    const DEPLOYED = {
      own: { used: 1_000_000_000, allowance: 20_000_000_000 },
      shared: { used: 0, allowance: 20_000_000_000 },
      resets_at: DEC1,
    };
    const OLD = { used: 1_000_000_000, allowance: 20_000_000_000, resets_at: DEC1 };
    // A tab opened before the deploy holds the old contract, where the
    // answer was {used, allowance, resets_at}: the new answer is refused by
    // its strict decoder, so the hook gets an error and shows nothing.
    const old = structuredClone(SCHEMA) as unknown as {
      channels: { http: { messages: Record<string, { fields: object; optional?: string[] }> } };
    };
    old.channels.http.messages['relay.usage.response'] = {
      fields: { used: 'u53', allowance: 'u53', resets_at: 'unix_ms' },
    };
    expect(() =>
      validateText(old as unknown as WireContract, 'http', 'relay.usage.response', JSON.stringify(DEPLOYED)),
    ).toThrow();
    // This dashboard against a control plane not yet updated: refused too.
    expect(() => decodeHttp('relay.usage.response', JSON.stringify(OLD))).toThrow();
    const api = new HttpApi(async () => new Response(JSON.stringify(OLD), { status: 200 })).forUser(
      'u_1',
      () => {},
    );
    await expect(api.relayUsage()).rejects.toThrow();
    let asked = false;
    const { container } = renderWith(async () => {
      asked = true;
      throw new Error('relay.usage.response: refused');
    });
    await waitFor(() => expect(asked).toBe(true));
    expect(container.innerHTML).toBe('');
    cleanup();
    // And a shape that got past the decoder anyway (no pool, or a pool
    // without its numbers): nothing, never "NaN of NaN GB".
    expect(relayPools(OLD as unknown as RelayUsageResponse)).toEqual([]);
    expect(relayPools({ own: { allowance: 5 }, resets_at: DEC1 } as unknown as RelayUsageResponse)).toEqual(
      [],
    );
    for (const odd of [OLD, { resets_at: DEC1 }]) {
      let seen = false;
      const r = renderWith(async () => {
        seen = true;
        return odd as unknown as RelayUsageResponse;
      });
      await waitFor(() => expect(seen).toBe(true));
      await new Promise((res) => setTimeout(res, 0));
      expect(r.container.innerHTML).toBe('');
      expect(r.container.textContent).not.toContain('NaN');
      cleanup();
    }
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
