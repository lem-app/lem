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
/** Every request, its answer's body included, is cut after this long: a
 * hung one (a half-open connection on a phone) would otherwise hold the
 * Web Lock it is sent under, and every window of this host behind it
 * (PR #252 review, S3-2). */
export const TAB_FETCH_MS = 10_000;
const MAX_BODY = 64 * 1024;
/** The longest wait a Retry-After is taken for: past it, an hour. */
const MAX_RETRY_S = 3600;

/** A limit (429 rate_limited), with its Retry-After in seconds when the
 * answer gave a usable one. */
export class TabLimited extends ProblemError {
  constructor(
    problem: Problem,
    readonly retryAfter: number | null,
  ) {
    super(problem);
  }
}

/** Retry-After as delta-seconds or an HTTP date (RFC 9110 §10.2.3); null for
 * anything else. */
export function retryAfter(h: Pick<Headers, 'get'>, now = Date.now()): number | null {
  const v = h.get('Retry-After')?.trim() ?? '';
  if (/^\d{1,9}$/.test(v)) return Math.min(Number(v), MAX_RETRY_S);
  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(v)) return null;
  const at = Date.parse(v);
  if (Number.isNaN(at)) return null;
  return Math.min(Math.max(0, Math.ceil((at - now) / 1000)), MAX_RETRY_S);
}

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
    const cut = new AbortController();
    const timer = setTimeout(() => cut.abort(new Error(`no answer from ${path}`)), TAB_FETCH_MS);
    init.signal = cut.signal;
    let res: Response;
    let text: string;
    try {
      // The signal ends a body still coming in too; a fetch that ignored
      // it is raced all the same.
      const stopped = new Promise<never>((_, reject) => {
        cut.signal.addEventListener('abort', () => reject(new Error(`no answer from ${path}`)), {
          once: true,
        });
      });
      res = await Promise.race([this.fetchImpl(TAB_API + path, init), stopped]);
      text = await Promise.race([res.text(), stopped]);
    } finally {
      clearTimeout(timer);
    }
    if (text.length > MAX_BODY) throw new Error('response too large');
    if (res.status !== okStatus) {
      let problem: Problem;
      try {
        problem = decodeHttp('problem', text);
      } catch {
        throw new Error(`unexpected ${res.status} from ${path}`);
      }
      if (problem.status !== res.status) throw new Error(`unexpected ${res.status} from ${path}`);
      if (problem.code === 'rate_limited') throw new TabLimited(problem, retryAfter(res.headers));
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
