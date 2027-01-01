// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { decodeHttp, encodeHttp, reportTokenField, SCHEMA } from './wire';
import type {
  ConnectionCreateRequest,
  ConnectionCreateResponse,
  HttpBodies,
  InvitationRef,
  LinkClaim,
  LinkHello,
  MachineListResponse,
  MachineSummary,
  OperationCreateRequest,
  OperationCreateResponse,
  SecretCreateRequest,
  SecretCreateResponse,
  LockCreateRequest,
  LockCreateResponse,
  PresenceResponse,
  Problem,
  ReportCreateRequest,
  ShareConfirmRequest,
  ShareCreateRequest,
  ShareCreateResponse,
  ShareItem,
  ShareListResponse,
  SharedListResponse,
  InventoryItem,
  ResourceListAnswer,
  ResourceListResponse,
  ServiceItem,
  SealedPutRequest,
  SealedResponse,
  MeResponse,
  SessionListResponse,
  RelayUsageResponse,
  TabCreateRequest,
  TabResolveResponse,
  WorkspaceResponse,
  WorkspaceState,
} from './types';

export class ProblemError extends Error {
  readonly problem: Problem;
  // Seconds from the response's Retry-After, when it sent one as a number.
  readonly retryAfter: number | null;
  constructor(problem: Problem, retryAfter: number | null = null) {
    super(problem.title);
    this.name = 'ProblemError';
    this.problem = problem;
    this.retryAfter = retryAfter;
  }
}

const MAX_RETRY_AFTER_S = 3600;

function retryAfterSeconds(res: Response): number | null {
  const v = res.headers.get('Retry-After')?.trim() ?? '';
  return /^\d{1,9}$/.test(v) ? Math.min(Number(v), MAX_RETRY_AFTER_S) : null;
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export type WorkspacePut =
  | { kind: 'stored'; revision: number }
  | { kind: 'conflict'; userId: string; revision: number; state: WorkspaceState };

// The revision of each document that was sent, 0 for the other.
export type SealedPut =
  { kind: 'stored'; names: number; workspace: number } | { kind: 'conflict'; now: SealedResponse };

export interface Api {
  me(): Promise<MeResponse | null>;
  // held: also which of them came back with an older copy's state.
  machines(opts?: { signal?: AbortSignal; held?: boolean }): Promise<MachineListResponse>;
  resources(machineId: string): Promise<ResourceListResponse>;
  createConnection(req: ConnectionCreateRequest): Promise<ConnectionCreateResponse>;
  createOperation(req: OperationCreateRequest): Promise<OperationCreateResponse>;
  createSecret(req: SecretCreateRequest): Promise<SecretCreateResponse>;
  // Reads what a machine holds of Lock, or hands it Changes. No connection to the machine.
  createLock(req: LockCreateRequest): Promise<LockCreateResponse>;
  /** lastSeen: only if the machine was not seen since (0: never), else 409 conflict. */
  revokeMachine(machineId: string, lastSeen?: number): Promise<void>;
  renameMachine(machineId: string, alias: string): Promise<void>;
  // The machine may be off: it is told before anything else once it is back.
  revokeMachineGrant(machineId: string, grantId: string): Promise<void>;
  copySeen(machineId: string): Promise<void>;
  sessions(): Promise<SessionListResponse>;
  logoutAll(): Promise<void>;
  // Every session of the user but this one.
  logoutOthers(): Promise<void>;
  // Refused as reauth_required once the question was answered, or some minutes after the sign-in.
  trustBrowser(): Promise<void>;
  untrustBrowser(): Promise<void>;
  disconnectIdentity(provider: string): Promise<void>;
  ackNotices(seq: number): Promise<void>;
  relayUsage(): Promise<RelayUsageResponse | null>;
  workspace(): Promise<WorkspaceResponse>;
  // keepalive, so a write outlives the page. The 64 KiB keepalive budget is shared by every
  // keepalive request in flight: workspace-sync keeps one write in flight and checks the 32 KiB
  // cap.
  putWorkspace(userId: string, revision: number, state: WorkspaceState): Promise<WorkspacePut>;

  // With sharing off every one of these is the uniform not_found an unknown path gets.

  shares(): Promise<ShareListResponse>;
  // The link token is given only here.
  createShare(req: ShareCreateRequest): Promise<ShareCreateResponse>;
  confirmShare(shareId: string, shown: ShareConfirmRequest): Promise<ShareItem>;
  repinShare(shareId: string): Promise<ShareItem>;
  revokeShare(shareId: string): Promise<void>;
  dismissShareNotice(shareId: string): Promise<void>;
  leaveShare(shareId: string): Promise<void>;
  lookupInvitation(ref: InvitationRef): Promise<ShareItem>;
  acceptInvitation(ref: InvitationRef): Promise<ShareItem>;
  declineInvitation(ref: InvitationRef): Promise<void>;
  shared(): Promise<SharedListResponse>;
  machinePresence(machineId: string): Promise<PresenceResponse>;
  sharedPresence(shareId: string): Promise<PresenceResponse>;
  report(req: ReportCreateRequest, from?: { invitationToken?: string }): Promise<string>;

  // With own tabs off every one of these is the uniform not_found an unknown path gets.

  resolveTab(label: string): Promise<TabResolveResponse | null>;
  createTab(req: TabCreateRequest): Promise<string>;
  // Never raises: the contract takes only off and ask.
  lowerTabCopy(machineId: string, copy: 'off' | 'ask'): Promise<void>;

  // The link ceremony's meeting point (machine/link.ts): rid only, never the line's secret.
  openLink(rid: string): Promise<void>;
  // This user adds the machine not enrolled yet that answered rid, in tenantId, named alias.
  claimLink(rid: string, tenantId: string, alias: string): Promise<LinkClaim>;
  // Null while no machine has answered.
  linkHello(rid: string): Promise<LinkHello | null>;
  replyLink(rid: string, mac: string, sealed: string): Promise<void>;
}

const MAX_BODY = 256 * 1024;
// For the new cookie to arrive.
const COOKIE_MS = 250;

export const USER_HEADER = 'Lem-User';
const ME_PATH = '/v1/me';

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

// The session cookie is shared by every tab, so a page built for one user may send another's.
// The first user_mismatch, from any request, ends the page: nothing is retried, and every later
// request fails without being sent.
export class HttpApi implements Api {
  private readonly fetch: Fetch;
  private readonly user: PageUser | null;
  onSignedOut: (() => void) | null = null;
  // What reads the names a machine sealed.
  names: {
    machines(list: readonly MachineSummary[]): void;
    open(list: ResourceListResponse): Promise<ResourceListResponse>;
  } | null = null;
  // What reads and writes the names of machines, where the control plane is not to (machine/sealed-account.ts).
  account: {
    machines(list: MachineSummary[]): Promise<MachineSummary[]>;
    rename(machineId: string, name: string, readable: () => Promise<void>): Promise<void>;
    claim(name: string, claim: (alias: string) => Promise<LinkClaim>): Promise<LinkClaim>;
    share(s: ShareItem): ShareItem;
    revoked(machineId: string): void;
  } | null = null;
  constructor(
    fetchImpl: Fetch = (i, init) => fetch(i, init),
    user: PageUser | null = null,
    private readonly mayBeTrusted: () => boolean = () => false,
  ) {
    this.fetch = fetchImpl;
    this.user = user;
  }

  // mayBeTrusted: whether another tab may trust this browser meanwhile, which changes the cookie.
  forUser(userId: string, onForeign: () => void, mayBeTrusted: () => boolean = () => false): HttpApi {
    if (this.user !== null) throw new Error('the API is bound to a user already');
    if (userId === '') throw new Error('no user');
    return new HttpApi(this.fetch, new PageUser(userId, onForeign), mayBeTrusted);
  }

  close(): void {
    this.user?.close();
  }

  private headers(path: string, base: Record<string, string>): Record<string, string> {
    if (this.user?.ended === true) throw new Error('This sign-in has ended.');
    if (path === ME_PATH) return base;
    if (this.user === null) throw new Error(`${path}: the page's user is not known yet`);
    return { ...base, [USER_HEADER]: this.user.id };
  }

  private refused(problem: Problem, retryAfter: number | null = null): ProblemError {
    if (problem.code === 'user_mismatch' && this.user !== null) this.user.foreign();
    if (problem.code === 'unauthenticated') this.onSignedOut?.();
    return new ProblemError(problem, retryAfter);
  }

  // Trusting the browser in another tab gives it a new cookie and refuses the old one at once: what was
  // on its way with the old one is sent once more. Nothing had been done with it.
  private cookieChanged(problem: Problem): boolean {
    return problem.code === 'unauthenticated' && this.user !== null && !this.user.ended;
  }

  private async call<K extends keyof HttpBodies>(
    method: 'GET' | 'POST',
    path: string,
    expect: K | null,
    okStatus: number,
    body?: { name: string; value: object },
    {
      signal,
      emptyStatus,
      keepalive = false,
      resend = this.mayBeTrusted(),
    }: {
      signal?: AbortSignal;
      // A status that means "nothing yet": its empty body is null.
      emptyStatus?: number;
      // So that it outlives the page.
      keepalive?: boolean;
      resend?: boolean;
    } = {},
  ): Promise<HttpBodies[K] | null> {
    const init: RequestInit = {
      method,
      credentials: 'same-origin',
      redirect: 'error',
      keepalive,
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
    if (emptyStatus !== undefined && res.status === emptyStatus) {
      if (text !== '') throw new Error(`unexpected body from ${path}`);
      return null;
    }
    if (res.status !== okStatus) {
      let problem: Problem;
      try {
        problem = decodeHttp('problem', text);
      } catch {
        throw new Error(`unexpected ${res.status} from ${path}`);
      }
      if (problem.status !== res.status) throw new Error(`unexpected ${res.status} from ${path}`);
      if (resend && this.cookieChanged(problem)) {
        await new Promise((r) => setTimeout(r, COOKIE_MS));
        return this.call(method, path, expect, okStatus, body, {
          signal,
          emptyStatus,
          keepalive,
          resend: false,
        });
      }
      // Only the connection create's wait is read: it is the one a pane waits out (the relay
      // credential limit); no other answer may hold a pane up.
      throw this.refused(problem, path === '/v1/connections' ? retryAfterSeconds(res) : null);
    }
    if (expect === null) {
      if (text !== '') throw new Error(`unexpected body from ${path}`);
      return null;
    }
    return decodeHttp(expect, text);
  }

  // GET /v1/me names no user (it is how a page learns its own): bound, an answer for another
  // user ends the page as user_mismatch does.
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

  async machines(opts: { signal?: AbortSignal; held?: boolean } = {}): Promise<MachineListResponse> {
    const r = must(
      await this.call(
        'GET',
        `/v1/machines?removed_by=1${opts.held ? '&held=1' : ''}&keys=1`,
        'machine.list.response',
        200,
        undefined,
        {
          signal: opts.signal,
        },
      ),
    );
    this.names?.machines(r.machines);
    return this.account === null ? r : { machines: await this.account.machines(r.machines) };
  }

  async resources(machineId: string): Promise<ResourceListResponse> {
    const r = must(
      await this.call(
        'GET',
        `/v1/machines/${encodeURIComponent(machineId)}/resources?names=1&terminals=1&machines=1`,
        'resource.list.response',
        200,
      ),
    );
    if (r.machine_id !== machineId) throw new Error('resource list for another machine');
    const services = r.resources.filter(isService);
    const list: ResourceListResponse = {
      ...r,
      resources: r.resources.filter(hasScreen),
      ...(services.length > 0 && { services }),
      unknown: r.unknown.filter((ref) => ref.kind !== 'service'),
    };
    return this.names === null ? list : this.names.open(list);
  }

  async createConnection(req: ConnectionCreateRequest): Promise<ConnectionCreateResponse> {
    return must(
      await this.call('POST', '/v1/connections', 'connection.create.response', 201, {
        name: 'connection.create.request',
        value: req,
      }),
    );
  }

  async createOperation(req: OperationCreateRequest): Promise<OperationCreateResponse> {
    return must(
      await this.call('POST', '/v1/operations', 'operation.create.response', 202, {
        name: 'operation.create.request',
        value: req,
      }),
    );
  }

  async createSecret(req: SecretCreateRequest): Promise<SecretCreateResponse> {
    return must(
      await this.call('POST', '/v1/secrets', 'secret.create.response', 202, {
        name: 'secret.create.request',
        value: req,
      }),
    );
  }

  async createLock(req: LockCreateRequest): Promise<LockCreateResponse> {
    return must(
      await this.call('POST', '/v1/locks', 'lock.create.response', 202, {
        name: 'lock.create.request',
        value: req,
      }),
    );
  }

  async revokeMachine(machineId: string, lastSeen?: number): Promise<void> {
    const unless = lastSeen === undefined ? '' : `?last_seen=${lastSeen}`;
    await this.call('POST', `/v1/machines/${encodeURIComponent(machineId)}/revoke${unless}`, null, 204);
    this.account?.revoked(machineId);
  }

  async revokeMachineGrant(machineId: string, grantId: string): Promise<void> {
    const path = `/v1/machines/${encodeURIComponent(machineId)}/grants/${encodeURIComponent(grantId)}/revoke`;
    await this.call('POST', path, null, 204);
  }

  async copySeen(machineId: string): Promise<void> {
    await this.call('POST', `/v1/machines/${encodeURIComponent(machineId)}/copy-seen`, null, 204);
  }

  async renameMachine(machineId: string, alias: string): Promise<void> {
    const readable = async () => {
      await this.call('POST', `/v1/machines/${encodeURIComponent(machineId)}/rename`, null, 204, {
        name: 'machine.rename.request',
        value: { alias },
      });
    };
    await (this.account === null ? readable() : this.account.rename(machineId, alias, readable));
  }

  async sessions(): Promise<SessionListResponse> {
    return must(await this.call('GET', '/v1/sessions', 'session.list.response', 200));
  }

  async logoutAll(): Promise<void> {
    await this.call('POST', '/auth/logout-all', null, 204);
  }

  async logoutOthers(): Promise<void> {
    await this.call('POST', '/auth/logout-others', null, 204);
  }

  async trustBrowser(): Promise<void> {
    await this.call('POST', '/v1/session/trust', null, 204);
  }

  async untrustBrowser(): Promise<void> {
    await this.call('POST', '/v1/session/untrust', null, 204, undefined, {
      keepalive: true,
      resend: false,
    });
  }

  async disconnectIdentity(provider: string): Promise<void> {
    await this.call('POST', `/v1/identities/${encodeURIComponent(provider)}/disconnect`, null, 204);
  }

  async ackNotices(seq: number): Promise<void> {
    await this.call('POST', '/v1/notices/ack', null, 204, {
      name: 'notice.ack.request',
      value: { seq },
    });
  }

  async workspace(): Promise<WorkspaceResponse> {
    return must(await this.call('GET', '/v1/workspace', 'workspace.response', 200));
  }

  async putWorkspace(
    userId: string,
    revision: number,
    state: WorkspaceState,
    resend = this.mayBeTrusted(),
  ): Promise<WorkspacePut> {
    const body = encodeHttp('workspace.put.request', { user_id: userId, revision, state });
    const { stored, text } = await this.put('/v1/workspace', body, true, resend);
    if (stored) return { kind: 'stored', revision: decodeHttp('workspace.put.response', text).revision };
    const c = decodeHttp('workspace.conflict', text);
    return { kind: 'conflict', userId: c.user_id, revision: c.revision, state: c.state };
  }

  async sealed(): Promise<SealedResponse> {
    return must(await this.call('GET', '/v1/sealed', 'sealed.response', 200));
  }

  // The layout alone may outlive the page, as putWorkspace: sealed it stays within the keepalive budget,
  // and the names may not.
  async putSealed(req: SealedPutRequest): Promise<SealedPut> {
    const body = encodeHttp('sealed.put.request', req);
    const { stored, text } = await this.put('/v1/sealed', body, req.names === undefined, this.mayBeTrusted());
    if (!stored) return { kind: 'conflict', now: decodeHttp('sealed.conflict', text) };
    const r = decodeHttp('sealed.put.response', text);
    return { kind: 'stored', names: r.names_revision ?? 0, workspace: r.workspace_revision ?? 0 };
  }

  // Over the revision in it, or not at all: then the answer is what is there.
  private async put(
    path: string,
    body: string,
    keepalive: boolean,
    resend: boolean,
  ): Promise<{ stored: boolean; text: string }> {
    const res = await this.fetch(path, {
      method: 'PUT',
      credentials: 'same-origin',
      redirect: 'error',
      keepalive,
      headers: this.headers(path, { 'Content-Type': 'application/json', Accept: 'application/json' }),
      body,
    });
    const text = await res.text();
    if (text.length > MAX_BODY) throw new Error('response too large');
    if (res.status === 200 || res.status === 409) return { stored: res.status === 200, text };
    let problem: Problem;
    try {
      problem = decodeHttp('problem', text);
    } catch {
      throw new Error(`unexpected ${res.status} from ${path}`);
    }
    if (problem.status !== res.status) throw new Error(`unexpected ${res.status} from ${path}`);
    if (resend && this.cookieChanged(problem)) {
      await new Promise((r) => setTimeout(r, COOKIE_MS));
      return this.put(path, body, keepalive, false);
    }
    throw this.refused(problem);
  }

  private named(s: ShareItem): ShareItem {
    return this.account?.share(s) ?? s;
  }

  async shares(): Promise<ShareListResponse> {
    const r = must(await this.call('GET', '/v1/shares', 'share.list.response', 200));
    return { ...r, shares: r.shares.map((s) => this.named(s)) };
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
    // What the screen showed goes with the confirmation, so the CP refuses a share that changed
    // since.
    const body = { name: 'share.confirm.request', value: shown };
    const r = must(await this.call('POST', `${sharePath(shareId)}/confirm`, 'share.response', 200, body));
    return this.named(r.share);
  }

  async repinShare(shareId: string): Promise<ShareItem> {
    // Empty body: the control plane builds the grant from the share it holds, and never learns
    // which program serves the port.
    return this.named(
      must(await this.call('POST', `${sharePath(shareId)}/repin`, 'share.response', 200)).share,
    );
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

  async openLink(rid: string): Promise<void> {
    await this.call('POST', '/v1/links', null, 204, {
      name: 'link.open.request',
      value: { rid },
    });
  }

  async claimLink(rid: string, tenantId: string, alias: string): Promise<LinkClaim> {
    const claim = async (as: string) =>
      must(
        await this.call('POST', `/v1/links/${encodeURIComponent(rid)}/claim`, 'link.claim.response', 200, {
          name: 'link.claim.request',
          value: { tenant_id: tenantId, alias: as },
        }),
      );
    return this.account === null ? claim(alias) : this.account.claim(alias, claim);
  }

  async linkHello(rid: string): Promise<LinkHello | null> {
    return this.call('GET', `/v1/links/${encodeURIComponent(rid)}`, 'link.hello.response', 200, undefined, {
      emptyStatus: 204,
    });
  }

  async replyLink(rid: string, mac: string, sealed: string): Promise<void> {
    await this.call('POST', `/v1/links/${encodeURIComponent(rid)}/reply`, null, 204, {
      name: 'link.reply.request',
      value: { mac, sealed },
    });
  }

  async lowerTabCopy(machineId: string, copy: 'off' | 'ask'): Promise<void> {
    await this.call('POST', '/v1/tabs/copy', null, 204, {
      name: 'tab.copy.request',
      value: { machine_id: machineId, copy },
    });
  }

  async relayUsage(): Promise<RelayUsageResponse | null> {
    try {
      return await this.call('GET', '/v1/relay/usage?machines=1', 'relay.usage.response', 200);
    } catch (e) {
      if (e instanceof ProblemError && e.problem.code === 'not_found') return null;
      throw e;
    }
  }
}

const sharePath = (shareId: string): string => `/v1/shares/${encodeURIComponent(shareId)}`;

const isService = (r: ResourceListAnswer['resources'][number]): r is ServiceItem => r.ref.kind === 'service';
const hasScreen = (r: ResourceListAnswer['resources'][number]): r is InventoryItem =>
  r.ref.kind !== 'service';

function must<T>(v: T | null): T {
  if (v === null) throw new Error('empty response');
  return v;
}

const localPath = (p: string): string => (/^\/(?![/\\])/.test(p) ? p : '/');

export function signInUrl(returnTo: string, issuer?: string): string {
  const at = issuer === undefined ? '' : `issuer=${encodeURIComponent(issuer)}&`;
  return `/auth/login?${at}return_to=${encodeURIComponent(localPath(returnTo))}`;
}

export function linkUrl(provider: string, returnTo: string): string {
  return `/auth/link?issuer=${encodeURIComponent(provider)}&return_to=${encodeURIComponent(localPath(returnTo))}`;
}

export function stepUpUrl(returnTo: string): string {
  return `/auth/step-up?return_to=${encodeURIComponent(localPath(returnTo))}`;
}
