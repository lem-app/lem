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

/**
 * The tab API on the shell's own t host (ADR-0014 §5.2,
 * docs/protocol/messages.md "Own tabs"): same-origin requests only, no
 * cookie (none is sent or read), every body checked against the wire
 * contract both ways, as the dashboard's API does. A read token goes in
 * Authorization: LemTab <token>; everything that creates access carries a
 * fresh signature instead (tab/session.ts makes them).
 */

import { ProblemError, type Fetch } from '@/api/client';
import type {
  ConnectionCreateResponse,
  HttpBodies,
  PresenceResponse,
  Problem,
  TabConnectionCreateRequest,
  TabMeResponse,
  TabNonceResponse,
  TabRevokeRequest,
  TabSessionRequest,
  TabTokenRequest,
  TabTokenResponse,
} from '@/api/types';
import { decodeHttp, encodeHttp } from '@/api/wire';

export const TAB_API = '/__lem/tab';
const MAX_BODY = 64 * 1024;
const LIMITED: Problem = {
  type: 'about:blank',
  title: 'Too many requests',
  status: 429,
  code: 'rate_limited',
};

/** What the shell asks of the tab API; tests use a fake. */
export interface TabApiLike {
  nonce(): Promise<TabNonceResponse>;
  /** The exchange; or, with the code alone, its burn (not_found either way). */
  session(req: TabSessionRequest): Promise<TabTokenResponse>;
  token(req: TabTokenRequest): Promise<TabTokenResponse>;
  me(token: string): Promise<TabMeResponse>;
  presence(token: string): Promise<PresenceResponse>;
  connect(req: TabConnectionCreateRequest): Promise<ConnectionCreateResponse>;
  revoke(shareId: string, req: TabRevokeRequest): Promise<void>;
}

export class TabApi implements TabApiLike {
  constructor(private readonly fetchImpl: Fetch = (i, init) => fetch(i, init)) {}

  private async call<K extends keyof HttpBodies>(
    method: 'GET' | 'POST',
    path: string,
    expect: K | null,
    okStatus: number,
    opts: { body?: { name: string; value: object }; token?: string } = {},
  ): Promise<HttpBodies[K] | null> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.token !== undefined) headers.Authorization = `LemTab ${opts.token}`;
    const init: RequestInit = {
      method,
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      headers,
    };
    if (opts.body !== undefined) init.body = encodeHttp(opts.body.name, opts.body.value);
    const res = await this.fetchImpl(TAB_API + path, init);
    const text = await res.text();
    if (text.length > MAX_BODY) throw new Error('response too large');
    if (res.status !== okStatus) {
      let problem: Problem;
      try {
        problem = decodeHttp('problem', text);
      } catch {
        // A 429 is a limit whatever its body says (a contract without the
        // problem's scope member refuses scope "network"): said as the
        // browser's own, never as the network's.
        if (res.status === 429) throw new ProblemError(LIMITED);
        throw new Error(`unexpected ${res.status} from ${path}`);
      }
      if (problem.status !== res.status) throw new Error(`unexpected ${res.status} from ${path}`);
      throw new ProblemError(problem);
    }
    if (expect === null) {
      if (text !== '') throw new Error(`unexpected body from ${path}`);
      return null;
    }
    return decodeHttp(expect, text);
  }

  private async must<T>(p: Promise<T | null>): Promise<T> {
    const v = await p;
    if (v === null) throw new Error('no body');
    return v;
  }

  nonce(): Promise<TabNonceResponse> {
    return this.must(this.call('POST', '/nonce', 'tab.nonce.response', 200));
  }

  session(req: TabSessionRequest): Promise<TabTokenResponse> {
    return this.must(
      this.call('POST', '/session', 'tab.token.response', 200, {
        body: { name: 'tab.session.request', value: req },
      }),
    );
  }

  token(req: TabTokenRequest): Promise<TabTokenResponse> {
    return this.must(
      this.call('POST', '/token', 'tab.token.response', 200, {
        body: { name: 'tab.token.request', value: req },
      }),
    );
  }

  me(token: string): Promise<TabMeResponse> {
    return this.must(this.call('GET', '/me', 'tab.me.response', 200, { token }));
  }

  presence(token: string): Promise<PresenceResponse> {
    return this.must(this.call('GET', '/presence', 'presence.response', 200, { token }));
  }

  connect(req: TabConnectionCreateRequest): Promise<ConnectionCreateResponse> {
    return this.must(
      this.call('POST', '/connections', 'connection.create.response', 201, {
        body: { name: 'tab.connection.create.request', value: req },
      }),
    );
  }

  async revoke(shareId: string, req: TabRevokeRequest): Promise<void> {
    await this.call('POST', `/shares/${encodeURIComponent(shareId)}/revoke`, null, 204, {
      body: { name: 'tab.revoke.request', value: req },
    });
  }
}
