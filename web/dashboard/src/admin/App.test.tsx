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

// The access token from the operator's side: the prompt, a wrong paste, a
// right one, a token that expires mid-session, and Forget token.

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createClient, type Fetch } from './api/client';
import { App } from './App';
import { EXPIRED_TOKEN, WRONG_TOKEN } from './components/TokenPrompt';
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

/** The control plane: accepts `accepted.token` only; records the tokens sent. */
function controlPlane(accepted: { token: string }, sent: string[]): Fetch {
  return async (_url, init) => {
    const t = new Headers(init.headers).get('Lem-Admin') ?? '';
    sent.push(t);
    if (t !== accepted.token) return new Response('{"error":"token"}', { status: 401 });
    return new Response(JSON.stringify(service), { status: 200 });
  };
}

function setup(accepted = { token: GOOD }) {
  const sent: string[] = [];
  const store = new TokenStore(sessionStorage);
  render(
    <ApiContext.Provider value={createClient(controlPlane(accepted, sent), store)}>
      <App store={store} />
    </ApiContext.Provider>,
  );
  return { sent, store };
}

/** Nowhere the operator, a screenshot or a shared link would carry it. */
function expectNowhere(token: string) {
  expect(location.href).not.toContain(token);
  expect(document.title).not.toContain(token);
  expect(document.body.textContent).not.toContain(token);
}

async function paste(token: string) {
  fireEvent.change(screen.getByLabelText('Access token'), { target: { value: `  ${token}\n` } });
  fireEvent.click(screen.getByRole('button', { name: 'Open' }));
}

describe('the access token', () => {
  beforeEach(() => {
    sessionStorage.clear();
    history.replaceState(null, '', '/admin/no-such-page?x=1');
  });
  afterEach(() => {
    sessionStorage.clear();
    history.replaceState(null, '', '/');
  });

  it('[secure] asks for a token before any request, and sends none without one', () => {
    const { sent } = setup();
    expect(screen.getByRole('heading', { name: 'Paste the access token' })).toBeTruthy();
    expect(
      screen.getByText(/ssh ubuntu@<control-plane host> cat \/var\/lib\/lem\/admin\/admin\.token/),
    ).toBeTruthy();
    const input = screen.getByLabelText('Access token');
    expect(input.getAttribute('type')).toBe('password');
    expect(input.getAttribute('autocomplete')).toBe('off');
    expect(input.getAttribute('spellcheck')).toBe('false');
    expect(sent).toEqual([]);
  });

  it('keeps the prompt for a wrong token, and stores nothing', async () => {
    const { sent } = setup();
    await paste('wrong-token');
    expect(await screen.findByText(WRONG_TOKEN)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Paste the access token' })).toBeTruthy();
    expect(sent).toEqual(['wrong-token']);
    expect(sessionStorage.getItem(TOKEN_KEY)).toBeNull();
  });

  it('[secure] keeps an accepted token in the tab only, sends it, and returns to the page asked for', async () => {
    const { sent } = setup();
    await paste(GOOD);
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeTruthy();
    expect(location.pathname + location.search).toBe('/admin/no-such-page?x=1');
    expect(sessionStorage.getItem(TOKEN_KEY)).toBe(GOOD);
    // The check, then the shell's own read of the service: the trimmed token both times.
    expect(sent.length).toBeGreaterThanOrEqual(2);
    expect(new Set(sent)).toEqual(new Set([GOOD]));
    expectNowhere(GOOD);
  });

  it('brings the prompt back, saying why, when a held token is refused', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'stale-token');
    setup();
    expect(await screen.findByText(EXPIRED_TOKEN)).toBeTruthy();
    expect(sessionStorage.getItem(TOKEN_KEY)).toBeNull();
    await paste(GOOD);
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeTruthy();
    expect(location.pathname).toBe('/admin/no-such-page');
  });

  it('forgets the token on request', async () => {
    sessionStorage.setItem(TOKEN_KEY, GOOD);
    const { store } = setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Forget token' }));
    expect(screen.getByRole('heading', { name: 'Paste the access token' })).toBeTruthy();
    expect(screen.queryByText(EXPIRED_TOKEN)).toBeNull();
    expect(sessionStorage.getItem(TOKEN_KEY)).toBeNull();
    expect(store.get()).toBeNull();
    expectNowhere(GOOD);
  });
});
