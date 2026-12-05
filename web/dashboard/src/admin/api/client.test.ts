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

import { describe, expect, it } from 'vitest';
import { TokenStore } from '../lib/token';
import { AdminError, apiUrl, createClient as makeClient, describeError, type Fetch } from './client';

const TOKEN = 'k7Qm2xV9pL0aZr4N8sT1uW6yB3cE5fH7jK9mP2qR4tV';

function held(token: string | null = TOKEN): TokenStore {
  const s = new TokenStore(null);
  if (token !== null) s.set(token);
  return s;
}

/** A client holding a token. */
const createClient = (f: Fetch, store: TokenStore = held()) => makeClient(f, store);

type Seen = { url: string; init: RequestInit }[];

function fake(status: number, body: string, seen: Seen = []): Fetch {
  return async (url, init) => {
    seen.push({ url, init });
    return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
  };
}

async function failure(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected a failure');
}

describe('admin api client', () => {
  it('[secure] sends Lem-Admin: <token> on a GET without credentials, the token never in the URL', async () => {
    const seen: Seen = [];
    await createClient(fake(200, '{"now_ms":1,"items":[],"total":0,"offset":0,"limit":50}', seen)).users({
      q: 'u_0',
      status: null,
    });
    expect(seen).toHaveLength(1);
    const { url, init } = seen[0] ?? { url: '', init: {} };
    expect(url).toBe('/admin/api/v1/users?q=u_0');
    expect(init.method).toBe('GET');
    expect(new Headers(init.headers).get('Lem-Admin')).toBe(TOKEN);
    expect(url).not.toContain(TOKEN);
    expect(init.credentials).toBe('omit');
  });

  it('builds URLs under /admin/api/v1, encoding ids', async () => {
    expect(apiUrl('/audit', { before: 10, type: '', user: null })).toBe('/admin/api/v1/audit?before=10');
    const seen: Seen = [];
    const api = createClient(fake(200, '{}', seen));
    await api.user('u/1');
    await api.signupEmail('al_1');
    await api.relay(null);
    await api.reports({ offset: 50, limit: 50 });
    await api.reportText('r_1');
    expect(seen.map((s) => s.url)).toEqual([
      '/admin/api/v1/users/u%2F1',
      '/admin/api/v1/signups/entries/al_1/email',
      '/admin/api/v1/relay',
      '/admin/api/v1/reports?offset=50&limit=50',
      '/admin/api/v1/reports/r_1/text',
    ]);
  });

  it('maps statuses to kinds, keeping the error code', async () => {
    const nf = await failure(createClient(fake(404, '{"error":"not_found"}')).user('u_1'));
    expect(nf).toBeInstanceOf(AdminError);
    expect(nf).toMatchObject({ kind: 'not_found', status: 404 });
    for (const status of [403, 421]) {
      const e = await failure(createClient(fake(status, '{"error":"forbidden"}')).system());
      expect(e).toMatchObject({ kind: 'refused', status });
    }
    const t = await failure(createClient(fake(503, '{"error":"timeout"}')).system());
    expect(t).toMatchObject({ kind: 'http', status: 503, code: 'timeout' });
    const bare = await failure(createClient(fake(500, 'oops')).system());
    expect(bare).toMatchObject({ kind: 'http', status: 500, code: 'error' });
  });

  it('turns a failed fetch into a network error, and passes an abort through', async () => {
    const down: Fetch = async () => {
      throw new TypeError('Failed to fetch');
    };
    expect(await failure(createClient(down).system())).toMatchObject({ kind: 'network' });
    const aborted: Fetch = async () => {
      throw new DOMException('aborted', 'AbortError');
    };
    expect(await failure(createClient(aborted).system())).toMatchObject({ name: 'AbortError' });
  });

  it('[secure] sends nothing without a token', async () => {
    const seen: Seen = [];
    const e = await failure(createClient(fake(200, '{}', seen), held(null)).overview('24h'));
    expect(e).toMatchObject({ kind: 'token', status: 401 });
    expect(seen).toEqual([]);
  });

  it('forgets a refused token, marking it expired', async () => {
    const store = held();
    const e = await failure(createClient(fake(401, '{"error":"token"}'), store).users({}));
    expect(e).toMatchObject({ kind: 'token', status: 401, code: 'token' });
    expect(store.snapshot()).toEqual({ token: null, expired: true });
  });

  it('keeps a newer token when an older one is refused', () => {
    const store = held('new');
    store.refused('old');
    expect(store.get()).toBe('new');
  });

  it('checks a pasted token without touching the held one', async () => {
    const seen: Seen = [];
    const store = held(null);
    const api = createClient(fake(401, '{"error":"token"}', seen), store);
    expect(await failure(api.check('wrong'))).toMatchObject({ kind: 'token' });
    expect(new Headers(seen[0]?.init.headers).get('Lem-Admin')).toBe('wrong');
    expect(seen[0]?.url).toBe('/admin/api/v1/service');
    expect(store.snapshot()).toEqual({ token: null, expired: false });
  });

  it('says what went wrong in the design’s words', () => {
    expect(describeError(new AdminError('token', 401, 'token'), 'users')).toBe(
      'The access token has expired: lem-control restarted. Fetch the new one.',
    );
    expect(describeError(new AdminError('network', 0, 'network'), 'users')).toBe(
      'Cannot reach the control plane. Is the SSH tunnel still open?',
    );
    expect(describeError(new AdminError('refused', 421, 'misdirected'), 'users', '8441')).toBe(
      'This page must be opened at http://127.0.0.1:8441/admin/ through the SSH tunnel.',
    );
    expect(describeError(new AdminError('not_found', 404, 'not_found'), 'this user')).toBe(
      'Could not read this user: it does not exist on this control plane.',
    );
    expect(describeError(new AdminError('http', 503, 'timeout'), 'the overview')).toBe(
      'Could not read the overview: the control plane answered 503 (timeout).',
    );
    expect(describeError(new Error('x'), 'relay usage')).toBe('Could not read relay usage.');
  });
});
