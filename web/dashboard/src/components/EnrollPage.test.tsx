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

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { LemContext, type Lem } from '@/app-context';
import { ProblemError, type Api } from '@/api/client';
import type { EnrollmentApproveRequest } from '@/api/types';
import { EnrollPage, needsStepUp } from './EnrollPage';

const NOW = 1_800_000_000_000;

function renderWith(api: Partial<Api>, authAgeMs: number) {
  const lem = {
    api: { machines: async () => ({ machines: [] }), ...api } as Api,
    session: { user_id: 'u_1', tenant_id: 't_1', display_name: 'Ada', auth_time: NOW - authAgeMs },
  } as unknown as Lem;
  return render(
    <LemContext.Provider value={lem}>
      <EnrollPage now={() => NOW} />
    </LemContext.Provider>,
  );
}

const lookup = async () => ({
  enrollment_id: 'enr_1',
  hints: { hostname: 'build-box', os: 'linux', agent_version: '0.1.0' },
  key_fingerprint: 'ABCD-EFGH-IJKL-MNOP-QRST',
  start_network: '203.0.113.0/24',
  expires_at: NOW + 600_000,
});

afterEach(cleanup);

describe('enrollment approval', () => {
  it('step-up after 10 minutes', () => {
    expect(needsStepUp(NOW - 9 * 60_000, NOW)).toBe(false);
    expect(needsStepUp(NOW - 11 * 60_000, NOW)).toBe(true);
  });

  it('code, then what the machine is and what approving grants, then approve into the session tenant', async () => {
    const approved: EnrollmentApproveRequest[] = [];
    const codes: string[] = [];
    renderWith(
      {
        lookupEnrollment: async (c: string) => {
          codes.push(c);
          return lookup();
        },
        approveEnrollment: async (r: EnrollmentApproveRequest) => {
          approved.push(r);
        },
      },
      60_000,
    );
    expect(screen.getByText(/Never type a code someone sent you/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'bcdf-ghjk' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() =>
      expect(screen.getByTestId('key-fingerprint').textContent).toBe('ABCD-EFGH-IJKL-MNOP-QRST'),
    );
    expect(codes).toEqual(['BCDFGHJK']);
    expect(screen.getByText('build-box')).toBeTruthy();
    expect(screen.getByText('203.0.113.0/24')).toBeTruthy();
    expect(screen.getByText(/gets no access to your account/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(approved.length).toBe(1));
    expect(approved[0]).toEqual({
      user_code: 'BCDFGHJK',
      enrollment_id: 'enr_1',
      tenant_id: 't_1',
      alias: 'build-box',
    });
    await waitFor(() => expect(screen.getByText(/Answer yes on the machine/)).toBeTruthy());
  });

  it('an old sign-in asks for step-up before any code is typed', () => {
    renderWith({ lookupEnrollment: lookup }, 30 * 60_000);
    const link = screen.getByRole('link', { name: 'Confirm it is you' });
    expect(link.getAttribute('href')).toBe('/auth/login?return_to=%2Fenroll&max_age=0');
    expect(screen.queryByLabelText('Code')).toBeNull();
  });

  it('reauth_required from the CP turns into step-up, and the code is not kept', async () => {
    renderWith(
      {
        lookupEnrollment: lookup,
        approveEnrollment: async () => {
          throw new ProblemError({
            type: 'about:blank',
            title: 'Re-authenticate',
            status: 403,
            code: 'reauth_required',
          });
        },
      },
      60_000,
    );
    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'BCDFGHJK' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => screen.getByTestId('key-fingerprint'));
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(screen.getByRole('link', { name: 'Confirm it is you' })).toBeTruthy());
    expect(screen.queryByTestId('key-fingerprint')).toBeNull();
  });

  it('a malformed code is refused locally', async () => {
    const codes: string[] = [];
    renderWith(
      {
        lookupEnrollment: async (c: string) => {
          codes.push(c);
          return lookup();
        },
      },
      60_000,
    );
    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'AAAA-1111' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/8 letters/));
    expect(codes).toEqual([]);
  });
});
