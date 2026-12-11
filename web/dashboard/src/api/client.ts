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

import { decodeHttp, encodeHttp, reportTokenField, SCHEMA } from './wire';
import type {
  ConnectionCreateRequest,
  ConnectionCreateResponse,
  EnrollmentApproveRequest,
  EnrollmentLookupResponse,
  HttpBodies,
  InvitationRef,
  MachineListResponse,
  OperationCreateResponse,
  PresenceResponse,
  Problem,
  ReportCreateRequest,
  ShareConfirmRequest,
  ShareCreateRequest,
  ShareCreateResponse,
  ShareItem,
  ShareListResponse,
  SharedListResponse,
  ResourceListResponse,
  MeResponse,
  SessionListResponse,
  RelayUsageResponse,
  TabCreateRequest,
  TabResolveResponse,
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
  /** Renames a machine; ProblemError alias_taken when another of the
   * user's machines has the name. */
  renameMachine(machineId: string, alias: string): Promise<void>;
  sessions(): Promise<SessionListResponse>;
  logoutAll(): Promise<void>;
  /** Dismisses the machine notices up to `seq`, the newest one shown (ADR-0007 §3.4). */
  ackNotices(seq: number): Promise<void>;
  /** This month's relay usage; null when the deployment sets no allowance. */
  relayUsage(): Promise<RelayUsageResponse | null>;
  /** The user's workspace, the same on every device (revision 0: none yet). */
  workspace(): Promise<WorkspaceResponse>;
  /** Writes user `userId`'s workspace over `revision`, the one last read
   * or written; with keepalive, so a write under way outlives the page. The
   * body is at most 32 KiB (about 24 KB in practice, ADR-0015 M-10), and
   * the 64 KiB keepalive allowance is shared by every keepalive request the
   * page has in flight: runtime/workspace-sync.ts keeps one write in flight
   * at most (busy), which keeps it within the allowance; with version 2 it
   * checks the body against the 32 KiB cap before sending it
   * (runtime/workspace-format.ts, V2's writable). Version 1, or version 2
   * where the deployment turns it on (me.response panes). */
  putWorkspace(userId: string, revision: number, state: WorkspaceState): Promise<WorkspacePut>;

  // Sharing (docs/design/sharing-api.md). With sharing off every one of
  // these is the uniform not_found an unknown path gets.

  /** GET /v1/shares: every share the user made, newest first. */
  shares(): Promise<ShareListResponse>;
  /** POST /v1/shares: an invitation, and its link token (given only here). */
  createShare(req: ShareCreateRequest): Promise<ShareCreateResponse>;
  /** POST /v1/shares/{id}/confirm: the owner gives access (step-up), to
   * exactly what the confirm screen showed (`shown`): a share that no
   * longer matches it is refused (conflict). */
  confirmShare(shareId: string, shown: ShareConfirmRequest): Promise<ShareItem>;
  /** POST /v1/shares/{id}/repin: the owner's Continue sharing of a held
   * app share (step-up; ADR-0013 §5.2): the share, held cleared. */
  repinShare(shareId: string): Promise<ShareItem>;
  /** POST /v1/shares/{id}/revoke: cancel, decline or Stop sharing. */
  revokeShare(shareId: string): Promise<void>;
  /** POST /v1/shares/{id}/dismiss: the owner's notice of a share given on
   * its acceptance, dismissed. */
  dismissShareNotice(shareId: string): Promise<void>;
  /** POST /v1/shares/{id}/leave: the grantee's Leave. */
  leaveShare(shareId: string): Promise<void>;
  lookupInvitation(ref: InvitationRef): Promise<ShareItem>;
  acceptInvitation(ref: InvitationRef): Promise<ShareItem>;
  declineInvitation(ref: InvitationRef): Promise<void>;
  /** GET /v1/shared: Shared with me. */
  shared(): Promise<SharedListResponse>;
  /** Who is attached to the owner's machine's terminals now. */
  machinePresence(machineId: string): Promise<PresenceResponse>;
  /** Who is attached to a terminal shared with the user now. */
  sharedPresence(shareId: string): Promise<PresenceResponse>;
  /** POST /v1/reports: the report's ID. From the invitation page, the
   * link's token goes along once the contract takes it (reportTokenField). */
  report(req: ReportCreateRequest, from?: { invitationToken?: string }): Promise<string>;

  // Own tabs (ADR-0014). With own tabs off every one of these is the
  // uniform not_found an unknown path gets.

  /** GET /v1/tabs/resolve/{label}: the resource a t label names for the
   * signed-in user; null for the uniform not_found (not one of theirs). */
  resolveTab(label: string): Promise<TabResolveResponse | null>;
  /** POST /v1/tabs: mints a code; the land URL the control plane built. */
  createTab(req: TabCreateRequest): Promise<string>;
  /** POST /v1/tabs/copy: lowers program copy in this session's open tabs
   * of the machine. Never raises: the contract takes only off and ask. */
  lowerTabCopy(machineId: string, copy: 'off' | 'ask'): Promise<void>;
}

const MAX_BODY = 256 * 1024;

/** The header naming the user a page was built for, on every request of
 * it but GET /v1/me (ADR-0003 implementation notes §H). */
export const USER_HEADER = 'Lem-User';
const ME_PATH = '/v1/me';

/** The user a page was built for, and what ends the page when the control
 * plane says the session is someone else's. Once ended, it stays ended. */
class PageUser {
  private over = false;
  constructor(
    readonly id: string,
    private readonly onForeign: () => void,
  ) {}
  get ended(): boolean {
    return this.over;
  }
  foreign(): void {
    if (this.over) return;
    this.over = true;
    this.onForeign();
  }
  close(): void {
    this.over = true;
  }
}

/**
 * The control plane's HTTP API. Unbound, it reads GET /v1/me only, from
 * which the page learns its user; forUser binds a new one to that user,
 * immutably, which names it (Lem-User) on every request. The session
 * cookie is the browser's, shared by every tab: a page built for one user
 * may send another's (signed in in another tab). The control plane then
 * answers user_mismatch, and the first such answer, from any request, ends
 * the page (onForeign, once): nothing is tried again, and every later
 * request fails without being sent.
 */
export class HttpApi implements Api {
  private readonly fetch: Fetch;
  private readonly user: PageUser | null;
  constructor(fetchImpl: Fetch = (i, init) => fetch(i, init), user: PageUser | null = null) {
    this.fetch = fetchImpl;
    this.user = user;
  }

  /** This API for a page built for userId; onForeign ends the page. */
  forUser(userId: string, onForeign: () => void): HttpApi {
    if (this.user !== null) throw new Error('the API is bound to a user already');
    if (userId === '') throw new Error('no user');
    return new HttpApi(this.fetch, new PageUser(userId, onForeign));
  }

  /** The page's sign-in has ended (here, or as another user's): nothing
   * but GET /v1/me is sent after. */
  close(): void {
    this.user?.close();
  }

  /** The headers of a request to path: Lem-User, but for /v1/me. Throws
   * for an unbound API (it reads /v1/me only), or an ended page. */
  private headers(path: string, base: Record<string, string>): Record<string, string> {
    if (path === ME_PATH) return base;
    if (this.user === null) throw new Error(`${path}: the page's user is not known yet`);
    if (this.user.ended) throw new Error('This sign-in has ended.');
    return { ...base, [USER_HEADER]: this.user.id };
  }

  /** A problem the control plane answered: user_mismatch ends the page. */
  private refused(problem: Problem): ProblemError {
    if (problem.code === 'user_mismatch' && this.user !== null) this.user.foreign();
    return new ProblemError(problem);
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
      headers: this.headers(
        path,
        body
          ? { 'Content-Type': 'application/json', Accept: 'application/json' }
          : { Accept: 'application/json' },
      ),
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
      throw this.refused(problem);
    }
    if (expect === null) {
      if (text !== '') throw new Error(`unexpected body from ${path}`);
      return null;
    }
    return decodeHttp(expect, text);
  }

  /** GET /v1/me: the session, or null when signed out. Bound, an answer
   * for another user than the page's (GET /v1/me names no user: it is how
   * a page learns its own) ends the page as user_mismatch does. */
  async me(): Promise<MeResponse | null> {
    let me: MeResponse | null;
    try {
      me = await this.call('GET', ME_PATH, 'me.response', 200);
    } catch (e) {
      if (e instanceof ProblemError && e.problem.code === 'unauthenticated') return null;
      throw e;
    }
    if (me !== null && this.user !== null && me.user.id !== this.user.id) {
      this.user.foreign();
      throw new Error('Signed in as someone else.');
    }
    return me;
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

  /** Renames a machine (machine.rename.request): 204, or 409 alias_taken. */
  async renameMachine(machineId: string, alias: string): Promise<void> {
    await this.call('POST', `/v1/machines/${encodeURIComponent(machineId)}/rename`, null, 204, {
      name: 'machine.rename.request',
      value: { alias },
    });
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
  async putWorkspace(userId: string, revision: number, state: WorkspaceState): Promise<WorkspacePut> {
    const res = await this.fetch('/v1/workspace', {
      method: 'PUT',
      credentials: 'same-origin',
      redirect: 'error',
      keepalive: true,
      headers: this.headers('/v1/workspace', {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      }),
      body: encodeHttp('workspace.put.request', { user_id: userId, revision, state }),
    });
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
    if (problem.status !== res.status) throw new Error(`unexpected ${res.status} from /v1/workspace`);
    throw this.refused(problem);
  }

  async shares(): Promise<ShareListResponse> {
    return must(await this.call('GET', '/v1/shares', 'share.list.response', 200));
  }

  async createShare(req: ShareCreateRequest): Promise<ShareCreateResponse> {
    return must(
      await this.call('POST', '/v1/shares', 'share.create.response', 201, {
        name: 'share.create.request',
        value: req,
      }),
    );
  }

  async confirmShare(shareId: string, shown: ShareConfirmRequest): Promise<ShareItem> {
    // What the screen showed goes with the confirmation, so the CP refuses
    // (409 conflict) a share that changed since, and one confirmed already.
    const body = { name: 'share.confirm.request', value: shown };
    return must(await this.call('POST', `${sharePath(shareId)}/confirm`, 'share.response', 200, body)).share;
  }

  async repinShare(shareId: string): Promise<ShareItem> {
    // The body is empty: the control plane builds the grant from the share
    // it holds, and never learns which program serves the port.
    return must(await this.call('POST', `${sharePath(shareId)}/repin`, 'share.response', 200)).share;
  }

  async revokeShare(shareId: string): Promise<void> {
    await this.call('POST', `${sharePath(shareId)}/revoke`, null, 204);
  }

  async dismissShareNotice(shareId: string): Promise<void> {
    await this.call('POST', `${sharePath(shareId)}/dismiss`, null, 204);
  }

  async leaveShare(shareId: string): Promise<void> {
    await this.call('POST', `${sharePath(shareId)}/leave`, null, 204);
  }

  async lookupInvitation(ref: InvitationRef): Promise<ShareItem> {
    return must(
      await this.call('POST', '/v1/invitations/lookup', 'share.response', 200, {
        name: 'invitation.request',
        value: ref,
      }),
    ).share;
  }

  async acceptInvitation(ref: InvitationRef): Promise<ShareItem> {
    return must(
      await this.call('POST', '/v1/invitations/accept', 'share.response', 200, {
        name: 'invitation.request',
        value: ref,
      }),
    ).share;
  }

  async declineInvitation(ref: InvitationRef): Promise<void> {
    await this.call('POST', '/v1/invitations/decline', null, 204, { name: 'invitation.request', value: ref });
  }

  async shared(): Promise<SharedListResponse> {
    return must(await this.call('GET', '/v1/shared', 'shared.list.response', 200));
  }

  async machinePresence(machineId: string): Promise<PresenceResponse> {
    return must(
      await this.call(
        'GET',
        `/v1/machines/${encodeURIComponent(machineId)}/presence`,
        'presence.response',
        200,
      ),
    );
  }

  async sharedPresence(shareId: string): Promise<PresenceResponse> {
    return must(
      await this.call('GET', `/v1/shared/${encodeURIComponent(shareId)}/presence`, 'presence.response', 200),
    );
  }

  async report(req: ReportCreateRequest, from?: { invitationToken?: string }): Promise<string> {
    const field = from?.invitationToken === undefined ? null : reportTokenField(SCHEMA);
    const value = field === null ? req : { ...req, [field]: from?.invitationToken };
    return must(
      await this.call('POST', '/v1/reports', 'report.create.response', 201, {
        name: 'report.create.request',
        value,
      }),
    ).id;
  }

  async resolveTab(label: string): Promise<TabResolveResponse | null> {
    try {
      return await this.call(
        'GET',
        `/v1/tabs/resolve/${encodeURIComponent(label)}`,
        'tab.resolve.response',
        200,
      );
    } catch (e) {
      if (e instanceof ProblemError && e.problem.code === 'not_found') return null;
      throw e;
    }
  }

  async createTab(req: TabCreateRequest): Promise<string> {
    return must(
      await this.call('POST', '/v1/tabs', 'tab.create.response', 201, {
        name: 'tab.create.request',
        value: req,
      }),
    ).url;
  }

  async lowerTabCopy(machineId: string, copy: 'off' | 'ask'): Promise<void> {
    await this.call('POST', '/v1/tabs/copy', null, 204, {
      name: 'tab.copy.request',
      value: { machine_id: machineId, copy },
    });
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

/** A share's path; the ID is encoded like any value put into a URL. */
const sharePath = (shareId: string): string => `/v1/shares/${encodeURIComponent(shareId)}`;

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
