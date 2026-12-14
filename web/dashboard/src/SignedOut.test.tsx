// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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

describe('the sign-in page and own tabs', () => {
  afterEach(() => {
    localStorage.clear();
    history.replaceState(null, '', '/');
  });

  it('on /tab/<label>, signing in returns there; on any other /tab/ path, home', () => {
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
