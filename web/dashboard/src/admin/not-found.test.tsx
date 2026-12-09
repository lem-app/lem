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

// A user or machine the control plane does not have: the not-found page.
// The id is the address's, which anyone can write and send: it is named,
// in a sentence, only when it has the control plane's id shape.

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createClient, type Fetch } from './api/client';
import { App } from './App';
import { ApiContext } from './lib/resource';
import { TOKEN_KEY, TokenStore } from './lib/token';

const GOOD = 'Zq3vN8xK1mP4rT7wY0bC2dF5gH9jL6sA3eU8iO1kQ2z';
const service = {
  now_ms: 1,
  service: {
    public_origin: 'https://lem.test',
    version: 'v0.1.5',
    commit: 'abc',
    latest_engine_version: '',
    started_ms: 0,
    signup: 'open',
  },
};

/** The service answers; every user and machine is not found. */
const controlPlane: Fetch = async (url) => {
  if (/\/(users|machines)\//.test(url)) return new Response('{"error":"not_found"}', { status: 404 });
  return new Response(JSON.stringify(service), { status: 200 });
};

function at(path: string) {
  history.replaceState(null, '', path);
  const store = new TokenStore(sessionStorage);
  render(
    <ApiContext.Provider value={createClient(controlPlane, store)}>
      <App store={store} />
    </ApiContext.Provider>,
  );
}

beforeEach(() => {
  sessionStorage.clear();
  sessionStorage.setItem(TOKEN_KEY, GOOD);
});
afterEach(cleanup);

const LONG = 'x'.repeat(200);
// Bidi controls (RLO, RLI, PDF), as a link would carry them, around words.
const BIDI = encodeURIComponent('u_‮gnp.exe⁧admin‬');

describe('the admin not-found page for a user or machine', () => {
  it('a user id of the control plane’s shape: named, in a sentence', async () => {
    at('/admin/users/u_01JDX5Q0Z8K3M4N5P6R7S8T9VW');
    await screen.findByRole('heading', { name: 'User not found' });
    expect(screen.getByTestId('not-found-id').textContent).toBe(
      'No user u_01JDX5Q0Z8K3M4N5P6R7S8T9VW on this control plane.',
    );
  });

  it('a machine id of the control plane’s shape: named, in a sentence', async () => {
    at('/admin/machines/m_01JDX5Q0Z8K3M4N5P6R7S8T9VW');
    await screen.findByRole('heading', { name: 'Machine not found' });
    expect(screen.getByTestId('not-found-id').textContent).toBe(
      'No machine m_01JDX5Q0Z8K3M4N5P6R7S8T9VW on this control plane.',
    );
  });

  for (const [what, path, heading] of [
    ['long text', `/admin/users/${LONG}`, 'User not found'],
    ['bidi controls', `/admin/users/${BIDI}`, 'User not found'],
    ['words', `/admin/machines/${encodeURIComponent('Call support at 555-0100')}`, 'Machine not found'],
    ['a machine id on the users page', '/admin/users/m_01JDX5Q0Z8K3M4N5P6R7S8T9VW', 'User not found'],
    ['lower case', '/admin/machines/m_01jdx5q0z8k3m4n5p6r7s8t9vw', 'Machine not found'],
  ] as const) {
    it(`an id that is not of that shape (${what}): no id shown at all`, async () => {
      at(path);
      await screen.findByRole('heading', { name: heading });
      expect(screen.queryByTestId('not-found-id')).toBeNull();
      const shown = document.querySelector('[data-testid="not-found"]')?.textContent ?? '';
      expect(shown).not.toMatch(/xxxxxxxxxx|gnp|admin|support|555|m_01|‮|⁧/);
    });
  }
});
