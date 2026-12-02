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

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { SignedOut } from './App';

function renderWith(site: string | null) {
  return render(
    <SignedOut
      retryLogout={() => Promise.resolve({ kind: 'none' })}
      retryClears={() => ({ stop: () => {}, kick: () => {} })}
      providers={[{ slug: 'google', name: 'Google' }]}
      site={site}
    />,
  );
}

afterEach(cleanup);

describe('the sign-in page', () => {
  it('on the hosted service, links the logo home and names the Terms and Privacy Policy', () => {
    renderWith('https://lem.gg');
    expect(screen.getByRole('link', { name: 'Lem home' }).getAttribute('href')).toBe('https://lem.gg');
    expect(screen.getByRole('link', { name: 'Terms' }).getAttribute('href')).toBe('https://lem.gg/terms/');
    expect(screen.getByRole('link', { name: 'Privacy Policy' }).getAttribute('href')).toBe(
      'https://lem.gg/privacy/',
    );
    expect(screen.getByText(/By signing in, you agree to the/).textContent).toBe(
      'By signing in, you agree to the Terms and Privacy Policy.',
    );
    expect(screen.queryByText(/two-step verification/)).toBeNull();
  });

  it('on a self-hosted control plane, links nowhere off-site and shows no terms', () => {
    renderWith(null);
    expect(screen.getByRole('img', { name: 'Lem' })).toBeTruthy();
    expect(screen.queryByText(/By signing in, you agree/)).toBeNull();
    expect(screen.queryByText(/two-step verification/)).toBeNull();
    expect(screen.getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual([
      '/auth/login?issuer=google&return_to=%2F',
    ]);
  });
});
