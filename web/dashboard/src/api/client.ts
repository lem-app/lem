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
 * The control plane's HTTP API, as the dashboard uses it. Cookie
 * authenticated (the HttpOnly session cookie is the only credential the
 * dashboard has, and it never sees it); every non-GET carries the browser's
 * Origin, which the CP checks (ADR-0002 N-04). Bodies are validated both ways
 * against the wire schema (api/wire.ts).
 */

import { decodeHttp, encodeHttp } from './wire';
import type {
  ConnectionCreateRequest,
  ConnectionCreateResponse,
  EnrollmentApproveRequest,
  EnrollmentLookupResponse,
  HttpBodies,
  MachineListResponse,
  OperationCreateResponse,
  Problem,
  ResourceListResponse,
  MeResponse,
  SessionListResponse,
  RelayUsageResponse,
  WorkspaceResponse,
  WorkspaceState,
} from './types';

/** A refusal from the CP, with its problem body. */
export class ProblemError extends Error {
  readonly problem: Problem;
  constructor(problem: Problem) {
    super(problem.title);
    this.name = 'ProblemError';
    this.problem = problem;
  }
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** What PUT /v1/workspace did: stored (the new revision), or refused for a
 * stale revision, with what is stored. */
export type WorkspacePut =
  | { kind: 'stored'; revision: number }
  | { kind: 'conflict'; userId: string; revision: number; state: WorkspaceState };

export interface Api {
  me(): Promise<MeResponse | null>;
  /** signal: aborts the request (a caller's own timeout). */
  machines(opts?: { signal?: AbortSignal }): Promise<MachineListResponse>;
  resources(machineId: string): Promise<ResourceListResponse>;
  createConnection(req: ConnectionCreateRequest): Promise<ConnectionCreateResponse>;
  createOperation(machineId: string, request: string): Promise<OperationCreateResponse>;
  lookupEnrollment(userCode: string): Promise<EnrollmentLookupResponse>;
  approveEnrollment(req: EnrollmentApproveRequest): Promise<void>;
  revokeMachine(machineId: string): Promise<void>;
  sessions(): Promise<SessionListResponse>;
  logoutAll(): Promise<void>;
  /** Dismisses the machine notices up to `seq`, the newest one shown (ADR-0007 §3.4). */
  ackNotices(seq: number): Promise<void>;
  /** This month's relay usage; null when the deployment sets no allowance. */
  relayUsage(): Promise<RelayUsageResponse | null>;
  /** The user's workspace, the same on every device (revision 0: none yet). */
  workspace(): Promise<WorkspaceResponse>;
  /** Writes user `userId`'s workspace over `revision`, the one last read
   * or written. keepalive: sent as the page goes away. */
  putWorkspace(
    userId: string,
    revision: number,
    state: WorkspaceState,
    opts?: { keepalive?: boolean },
  ): Promise<WorkspacePut>;
}

const MAX_BODY = 256 * 1024;

export class HttpApi implements Api {
  private readonly fetch: Fetch;
  constructor(fetchImpl: Fetch = (i, init) => fetch(i, init)) {
    this.fetch = fetchImpl;
  }

  private async call<K extends keyof HttpBodies>(
    method: 'GET' | 'POST',
    path: string,
    expect: K | null,
    okStatus: number,
    body?: { name: string; value: object },
    signal?: AbortSignal,
  ): Promise<HttpBodies[K] | null> {
    const init: RequestInit = {
      method,
      credentials: 'same-origin',
      redirect: 'error',
      headers: body
        ? { 'Content-Type': 'application/json', Accept: 'application/json' }
        : { Accept: 'application/json' },
    };
    if (body) init.body = encodeHttp(body.name, body.value);
    if (signal) init.signal = signal;
    const res = await this.fetch(path, init);
    const text = await res.text();
    if (text.length > MAX_BODY) throw new Error('response too large');
    if (res.status !== okStatus) {
      let problem: Problem;
      try {
        problem = decodeHttp('problem', text);
      } catch {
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

  async me(): Promise<MeResponse | null> {
    try {
      return await this.call('GET', '/v1/me', 'me.response', 200);
    } catch (e) {
      if (e instanceof ProblemError && e.problem.code === 'unauthenticated') return null;
      throw e;
    }
  }

  async machines(opts: { signal?: AbortSignal } = {}): Promise<MachineListResponse> {
    return must(await this.call('GET', '/v1/machines', 'machine.list.response', 200, undefined, opts.signal));
  }

  async resources(machineId: string): Promise<ResourceListResponse> {
    const r = must(
      await this.call(
        'GET',
        `/v1/machines/${encodeURIComponent(machineId)}/resources`,
        'resource.list.response',
        200,
      ),
    );
    if (r.machine_id !== machineId) throw new Error('resource list for another machine');
    return r;
  }

  async createConnection(req: ConnectionCreateRequest): Promise<ConnectionCreateResponse> {
    return must(
      await this.call('POST', '/v1/connections', 'connection.create.response', 201, {
        name: 'connection.create.request',
        value: req,
      }),
    );
  }

  async createOperation(machineId: string, request: string): Promise<OperationCreateResponse> {
    return must(
      await this.call('POST', '/v1/operations', 'operation.create.response', 202, {
        name: 'operation.create.request',
        value: { machine_id: machineId, request },
      }),
    );
  }

  async lookupEnrollment(userCode: string): Promise<EnrollmentLookupResponse> {
    return must(
      await this.call('POST', '/v1/enrollments/lookup', 'enrollment.lookup.response', 200, {
        name: 'enrollment.lookup.request',
        value: { user_code: userCode },
      }),
    );
  }

  async approveEnrollment(req: EnrollmentApproveRequest): Promise<void> {
    await this.call('POST', '/v1/enrollments/approve', null, 204, {
      name: 'enrollment.approve.request',
      value: req,
    });
  }

  /** Removes a machine for good (ADR-0002 §11): an empty body, 204. */
  async revokeMachine(machineId: string): Promise<void> {
    await this.call('POST', `/v1/machines/${encodeURIComponent(machineId)}/revoke`, null, 204);
  }

  /** The user's recent sign-ins (ADR-0007 §3.4). */
  async sessions(): Promise<SessionListResponse> {
    return must(await this.call('GET', '/v1/sessions', 'session.list.response', 200));
  }

  /** Signs out every session of the user, this one included (ADR-0007 §3.4). */
  async logoutAll(): Promise<void> {
    await this.call('POST', '/auth/logout-all', null, 204);
  }

  /**
   * Dismisses the machine-notices banner for this user on every device: the
   * CP hides notices up to `seq` (the newest shown), never later ones.
   */
  async ackNotices(seq: number): Promise<void> {
    await this.call('POST', '/v1/notices/ack', null, 204, {
      name: 'notice.ack.request',
      value: { seq },
    });
  }

  async workspace(): Promise<WorkspaceResponse> {
    return must(await this.call('GET', '/v1/workspace', 'workspace.response', 200));
  }

  /** PUT /v1/workspace. A 409 is no error: its body says what is stored. */
  async putWorkspace(
    userId: string,
    revision: number,
    state: WorkspaceState,
    opts: { keepalive?: boolean } = {},
  ): Promise<WorkspacePut> {
    const init: RequestInit = {
      method: 'PUT',
      credentials: 'same-origin',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: encodeHttp('workspace.put.request', { user_id: userId, revision, state }),
    };
    if (opts.keepalive === true) init.keepalive = true;
    const res = await this.fetch('/v1/workspace', init);
    const text = await res.text();
    if (text.length > MAX_BODY) throw new Error('response too large');
    if (res.status === 200)
      return { kind: 'stored', revision: decodeHttp('workspace.put.response', text).revision };
    if (res.status === 409) {
      const c = decodeHttp('workspace.conflict', text);
      return { kind: 'conflict', userId: c.user_id, revision: c.revision, state: c.state };
    }
    let problem: Problem;
    try {
      problem = decodeHttp('problem', text);
    } catch {
      throw new Error(`unexpected ${res.status} from /v1/workspace`);
    }
    throw new ProblemError(problem);
  }

  /** The relay allowance (ADR-0006 Appendix C); not_found means none is set. */
  async relayUsage(): Promise<RelayUsageResponse | null> {
    try {
      return await this.call('GET', '/v1/relay/usage', 'relay.usage.response', 200);
    } catch (e) {
      if (e instanceof ProblemError && e.problem.code === 'not_found') return null;
      throw e;
    }
  }
}

function must<T>(v: T | null): T {
  if (v === null) throw new Error('empty response');
  return v;
}

const localPath = (p: string): string => (/^\/(?![/\\])/.test(p) ? p : '/');

/** Where sign-in starts, at an issuer when one is named; return_to is a path on this origin. */
export function signInUrl(returnTo: string, issuer?: string): string {
  const at = issuer === undefined ? '' : `issuer=${encodeURIComponent(issuer)}&`;
  return `/auth/login?${at}return_to=${encodeURIComponent(localPath(returnTo))}`;
}

/** Re-authentication for approvals (ADR-0002 §4 step-up). */
export function stepUpUrl(returnTo: string): string {
  return `/auth/step-up?return_to=${encodeURIComponent(localPath(returnTo))}`;
}

/** Normalises a typed user code: upper case, dashes and spaces removed. */
export function normaliseUserCode(input: string): string | null {
  const s = input.toUpperCase().replace(/[-\s]/g, '');
  return /^[BCDFGHJKLMNPQRSTVWXZ]{8}$/.test(s) ? s : null;
}
