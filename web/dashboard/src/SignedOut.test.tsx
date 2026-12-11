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
import { markOpened } from './lib/own-tab';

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

  // Self-hosted (no hosted links, no terms): e2e/tests/specs/signin.spec.ts,
  // on the real control plane.

  it('says Staging on a staging deployment, and nothing of the kind elsewhere', () => {
    renderWith(null);
    expect(screen.queryByText('Staging')).toBeNull();
    cleanup();
    render(
      <SignedOut
        retryLogout={() => Promise.resolve({ kind: 'none' })}
        retryClears={() => ({ stop: () => {}, kick: () => {} })}
        providers={[{ slug: 'google', name: 'Google' }]}
        site={null}
        staging
      />,
    );
    expect(screen.getByText('Staging')).toBeTruthy();
  });
});

describe('the sign-in page and own tabs (ADR-0014)', () => {
  afterEach(() => {
    localStorage.clear();
    history.replaceState(null, '', '/');
  });

  it('says that apps opened in their own tab keep their data, once this browser opened one', () => {
    renderWith(null);
    expect(screen.queryByTestId('own-tab-signout-line')).toBeNull();
    cleanup();
    markOpened(localStorage);
    renderWith(null);
    expect(screen.getByTestId('own-tab-signout-line').textContent).toBe(
      'Apps you opened in their own tab keep their data in this browser until you open them here again.',
    );
  });

  it('[secure] on /tab/<label>, signing in returns there; on any other /tab/ path, home', () => {
    history.replaceState(null, '', '/tab/tabcdefghijklmnopqrst');
    renderWith(null);
    expect(screen.getByRole('link').getAttribute('href')).toBe(
      '/auth/login?issuer=google&return_to=%2Ftab%2Ftabcdefghijklmnopqrst',
    );
    cleanup();
    history.replaceState(null, '', '/tab/..%2F%2Fevil.test');
    renderWith(null);
    expect(screen.getByRole('link').getAttribute('href')).toBe('/auth/login?issuer=google&return_to=%2F');
  });
});
