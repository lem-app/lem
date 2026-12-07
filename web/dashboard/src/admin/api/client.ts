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

// The admin API's client (ADR-0012 §2.3, docs/design/admin.md §6): GET
// only, relative to this origin, and every request carries the access
// token as `Lem-Admin: <token>` (lib/token.ts), which the front door
// requires of the API; a 401 `token` answer forgets it and brings back the
// prompt. An email may go in a request's query string (the Users list's
// email search, the Machines list's search); it never goes in the page's
// own address.

import type {
  Audit,
  Enrollments,
  MachineDetail,
  Machines,
  Overview,
  Paged,
  Relay,
  Reports,
  Service,
  Signups,
  System,
  UserDetail,
  UserRow,
} from './types';
import { tokens as defaultTokens, type TokenStore } from '../lib/token';

export const API_BASE = '/admin/api/v1';

export type ErrorKind = 'network' | 'refused' | 'not_found' | 'token' | 'http';

/** A failed read, with what the page says about it (design §4.1). */
export class AdminError extends Error {
  readonly kind: ErrorKind;
  readonly status: number;
  readonly code: string;
  constructor(kind: ErrorKind, status: number, code: string) {
    super(`${kind} ${status} ${code}`);
    this.kind = kind;
    this.status = status;
    this.code = code;
  }
}

/** The sentence for a failed read of `what` ("users", "this machine"). */
export function describeError(err: unknown, what: string, port: string = location.port): string {
  if (!(err instanceof AdminError)) return `Could not read ${what}.`;
  switch (err.kind) {
    case 'network':
      return 'Cannot reach the control plane. Is the SSH tunnel still open?';
    case 'refused':
      return `This page must be opened at http://127.0.0.1:${port === '' ? '<port>' : port}/admin/ through the SSH tunnel.`;
    case 'not_found':
      return `Could not read ${what}: it does not exist on this control plane.`;
    case 'token':
      return 'The access token has expired: lem-control restarted. Fetch the new one.';
    case 'http':
      return `Could not read ${what}: the control plane answered ${err.status} (${err.code}).`;
  }
}

type Query = Readonly<Record<string, string | number | null | undefined>>;

export function apiUrl(path: string, q: Query = {}): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v === null || v === undefined || v === '') continue;
    p.set(k, String(v));
  }
  const s = p.toString();
  return `${API_BASE}${path}${s === '' ? '' : `?${s}`}`;
}

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export function createClient(
  fetchFn: Fetch = (i, init) => fetch(i, init),
  store: TokenStore = defaultTokens,
) {
  // `given`: a pasted token being checked, which the store does not hold
  // yet and a refusal of which leaves the store alone.
  async function get<T>(path: string, q: Query = {}, signal?: AbortSignal, given?: string): Promise<T> {
    const token = given ?? store.get();
    // No token, no request: the prompt shows instead.
    if (token === null) throw new AdminError('token', 401, 'token');
    let res: Response;
    try {
      res = await fetchFn(apiUrl(path, q), {
        method: 'GET',
        headers: { 'Lem-Admin': token, Accept: 'application/json' },
        credentials: 'omit',
        cache: 'no-store',
        signal,
      });
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') throw e;
      throw new AdminError('network', 0, 'network');
    }
    if (!res.ok) {
      let code = 'error';
      try {
        const body = (await res.json()) as { error?: unknown };
        if (typeof body.error === 'string') code = body.error;
      } catch {
        // not JSON: keep the status alone
      }
      const kind: ErrorKind =
        res.status === 401
          ? 'token'
          : res.status === 404
            ? 'not_found'
            : res.status === 403 || res.status === 421
              ? 'refused'
              : 'http';
      if (kind === 'token' && given === undefined) store.refused(token);
      throw new AdminError(kind, res.status, code);
    }
    return (await res.json()) as T;
  }
  return {
    /** Checks a pasted token by reading the service: resolves when the
     * control plane accepts it. The caller stores it. */
    check: (token: string, s?: AbortSignal) =>
      get<{ now_ms: number; service: Service }>('/service', {}, s, token),
    service: (s?: AbortSignal) => get<{ now_ms: number; service: Service }>('/service', {}, s),
    overview: (window: string, s?: AbortSignal) => get<Overview>('/overview', { window }, s),
    users: (q: Query, s?: AbortSignal) => get<Paged<UserRow>>('/users', q, s),
    user: (id: string, s?: AbortSignal) => get<UserDetail>(`/users/${encodeURIComponent(id)}`, {}, s),
    machines: (q: Query, s?: AbortSignal) => get<Machines>('/machines', q, s),
    machine: (id: string, s?: AbortSignal) =>
      get<MachineDetail>(`/machines/${encodeURIComponent(id)}`, {}, s),
    enrollments: (q: Query, s?: AbortSignal) => get<Enrollments>('/enrollments', q, s),
    signups: (s?: AbortSignal) => get<Signups>('/signups', {}, s),
    signupEmail: (id: string, s?: AbortSignal) =>
      get<{ now_ms: number; email: string }>(`/signups/entries/${encodeURIComponent(id)}/email`, {}, s),
    relay: (month: string | null, s?: AbortSignal) => get<Relay>('/relay', { month }, s),
    reports: (q: Query, s?: AbortSignal) => get<Reports>('/reports', q, s),
    reportText: (id: string, s?: AbortSignal) =>
      get<{ now_ms: number; text: string }>(`/reports/${encodeURIComponent(id)}/text`, {}, s),
    audit: (q: Query, s?: AbortSignal) => get<Audit>('/audit', q, s),
    system: (s?: AbortSignal) => get<System>('/system', {}, s),
  };
}

export type AdminApi = ReturnType<typeof createClient>;
