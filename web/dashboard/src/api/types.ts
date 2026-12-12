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
 * TypeScript shapes of the wire messages the dashboard sends and receives
 * (internal/protocol/wire/schema.json, docs/protocol/messages.md). A value
 * gets one of these types only after lem-wire.js has validated it against
 * the schema (api/wire.ts), which refuses unknown members; wire.test.ts
 * checks every golden vector of these messages decodes.
 */

export type Transport = 'auto' | 'relay';
export type Family = 'v4' | 'v6';
export type OpState = 'queued' | 'running' | 'succeeded' | 'failed';

export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

export interface Hints {
  hostname?: string;
  os?: string;
  engine_version?: string;
}

export type ResourceRef = { kind: 'terminal'; id: string } | { kind: 'app'; id: string };
export type Target = ResourceRef | { kind: 'machine'; id: string };

export interface TerminalItem {
  ref: { kind: 'terminal'; id: string };
  label: string;
  recovered?: boolean;
  created_at: number;
  updated_at: number;
  state: 'starting' | 'running' | 'stopping' | 'stopped' | 'exited' | 'lost' | 'failed';
  exit_code?: number;
  attached: number;
  last_attached_at?: number;
  unavailable?: boolean;
}

export interface AppItem {
  ref: { kind: 'app'; id: string };
  label: string;
  recovered?: boolean;
  created_at: number;
  updated_at: number;
  upstream: { kind: 'loopback'; port: number; family: Family };
  published: boolean;
  reachability: 'reachable' | 'unreachable' | 'foreign_listener';
}

export type InventoryItem = TerminalItem | AppItem;

export interface OpError {
  code:
    | 'not_found'
    | 'permission_denied'
    | 'invalid_argument'
    | 'unsupported'
    | 'unavailable'
    | 'not_resolvable'
    | 'foreign_listener'
    | 'busy'
    | 'idempotency_mismatch'
    | 'interrupted'
    | 'state_unavailable'
    | 'too_large'
    | 'name_taken'
    | 'internal';
  message: string;
  retryable: boolean;
  listener?: { uid: number; user?: string } | 'none';
}

// ---- HTTP bodies ----

export interface MeResponse {
  user: { id: string; issuer: string; email?: string; name: string };
  tenant: { id: string; name: string };
  step_up_fresh: boolean;
  cp_origin: string;
  /** This sign-in session's ID (not the cookie); binds a pending logout. */
  session_id?: string;
  /**
   * Machines added or re-keyed in the last 14 days and since the user last
   * dismissed the banner, newest first (ADR-0007 §3.4).
   */
  notices?: MachineNotice[];
  /** There were more notices than given (the newest are). */
  notices_more?: boolean;
  /** The release this control plane is (vX.Y.Z), whose engine is out;
   * absent for any other build. */
  latest_engine_version?: string;
  /** Sharing between users is on (ADR-0010); absent when off. */
  sharing?: boolean;
  /** Apps can be shared too: sharing is on and the frames are on another
   * registrable domain than the dashboard (ADR-0013 §7.1); absent
   * otherwise, and then nothing about sharing apps shows. */
  app_sharing?: boolean;
  /** Resources can be opened in their own tab (ADR-0014): the deployment
   * has own tabs on and its frames are cross-site with the dashboard;
   * absent otherwise, and then nothing about own tabs shows. */
  own_tab?: boolean;
  /** The dashboard keeps the workspace document as version 2 (ADR-0015
   * step 2): the deployment's LEM_PANES; absent otherwise, and then it keeps
   * version 1 and refuses a stored version 2. */
  panes?: boolean;
}

/** The limits a sharing route's limit_reached names (sharing-api.md §8). */
export type SharingLimit =
  | 'invitations_per_day'
  | 'invitations_pending'
  | 'shares'
  | 'people_per_resource'
  | 'guest_connections'
  | 'guest_connections_per_person';

export interface MachineNotice {
  /** Orders confirmations exactly; a dismissal names the newest shown. */
  seq: number;
  kind: 'added' | 'rekeyed';
  machine_id: string;
  /** The machine's alias when it was added or re-keyed. */
  alias: string;
  /** What the machine is called now, when it was renamed since. */
  current_alias?: string;
  at: number;
  network?: string;
}

/** GET /v1/sessions: the user's live sign-ins, by their public sd_ ID. */
export interface SessionListResponse {
  provider: string;
  sessions: SessionInfo[];
  /** Machines added or re-keyed in the last 90 days, dismissed or not, newest first. */
  machine_changes?: MachineNotice[];
  /** There were more than given (the newest are). */
  machine_changes_more?: boolean;
}

export interface SessionInfo {
  session_id: string;
  signed_in_at: number;
  network?: string;
  agent?: string;
  current: boolean;
}

export interface MachineSummary {
  machine_id: string;
  alias: string;
  status: 'active' | 'revoked';
  online: boolean;
  key_version: number;
  last_seen?: number;
  /** The engine version of its last hello (printable ASCII, display text);
   * absent before one. */
  engine_version?: string;
}

export interface MachineListResponse {
  machines: MachineSummary[];
}

export interface ResourceListResponse {
  machine_id: string;
  state_id: string;
  seq: number;
  resources: InventoryItem[];
  unknown: ResourceRef[];
}

export interface ConnectionCreateRequest {
  /** The user the page was built for: refused (403 user_mismatch) unless
   * the session's. */
  user_id: string;
  machine_id: string;
  resource: string;
  fp_b: string;
  transport: Transport;
  /** Present exactly when connecting to a terminal or app another user
   * shares with this one (a guest connection, ADR-0010 §6.2, ADR-0013). */
  share_id?: string;
  /** The cid of this page's attempt it gave up before it connected (the
   * relay fallback, a reconnect): the CP stops counting it, if it is this
   * page's own and never connected; otherwise it is ignored. */
  replaces?: string;
}

/** POST /v1/tabs (ADR-0014 §4.2 step 5): mint a code for one resource's own
 * tab, bound to the shell's pending open. */
export interface TabCreateRequest {
  user_id: string;
  machine_id: string;
  resource: string;
  /** A resource shared with the user: the share it opens through. */
  share_id?: string;
  /** The owner's program-copy mode for the machine in this browser, for
   * the owner's own terminal only; absent: off. */
  copy?: 'off' | 'ask' | 'allow';
  /** b = base64url(SHA-256(o ‖ jkt)), from the shell's fragment. */
  binding: string;
  /** The shell's open ID i, from its fragment. */
  open_id: string;
}

export interface TabCreateResponse {
  /** https://t<core>.<suffix>[:port]/__lem/tab/land#i=<i>&c=<code>, built by the CP. */
  url: string;
}

/** GET /v1/tabs/resolve/{label}: the resource a t label names for the user. */
export interface TabResolveResponse {
  machine_id: string;
  resource: string;
  share_id?: string;
}

export interface ConnectionCreateResponse {
  cid: string;
  permit: string;
  host_key: { pub: string; key_version: number };
  ice_servers: IceServer[];
  /** Why ice_servers holds no relay (ADR-0006 Appendix C.7): the user's
   * monthly allowance is used up, or the relay meter is not reporting. */
  relay?: 'exhausted' | 'unavailable';
  /** A guest terminal connection's stream mode (present exactly when
   * share_id was sent for a terminal): view under Can view, control under
   * Can type. Absent on an app's, a guest's or not. */
  mode?: 'control' | 'view';
}

/** GET /v1/relay/usage: this UTC month's relayed bytes (ADR-0006 App. C). */
/** One relay pool's month: bytes relayed and its allowance. */
export interface RelayPoolUsage {
  used: number;
  allowance: number;
}

/** The user's two relay pools (ADR-0015 §8.4): own, connections to their
 * own machines; shared, connections to what others shared with them. A
 * pool with an unlimited allowance is absent. */
export interface RelayUsageResponse {
  own?: RelayPoolUsage;
  shared?: RelayPoolUsage;
  /** Unix ms: the next UTC month's start. */
  resets_at: number;
}

export interface OperationCreateRequest {
  machine_id: string;
  request: string;
}

export interface OperationCreateResponse {
  key: string;
}

export interface EnrollmentLookupRequest {
  user_code: string;
}

export interface EnrollmentLookupResponse {
  enrollment_id: string;
  hints: Hints;
  key_fingerprint: string;
  start_network: string;
  expires_at: number;
}

export interface EnrollmentApproveRequest {
  user_code: string;
  enrollment_id: string;
  tenant_id: string;
  alias?: string;
  replaces_machine_id?: string;
}

export type ProblemCode =
  | 'bad_request'
  | 'unauthenticated'
  | 'reauth_required'
  | 'forbidden_origin'
  | 'not_found'
  | 'conflict'
  | 'too_large'
  | 'rate_limited'
  | 'internal'
  | 'unavailable'
  | 'not_reported'
  | 'relay_exhausted'
  | 'authorization_pending'
  | 'slow_down'
  | 'expired_token'
  | 'access_denied'
  | 'user_mismatch'
  | 'alias_taken'
  | 'invitation_mismatch'
  | 'limit_reached'
  | 'engine_outdated'
  | 'unknown_key';

export interface Problem {
  type: 'about:blank';
  title: string;
  status: number;
  code: ProblemCode;
  /** The deployment's abuse mailbox, on a report a limit turned away
   * (POST /v1/reports, rate_limited) only. Untrusted display text. */
  contact?: string;
  /** Which limit a limit_reached refusal hit (sharing-api.md §8). Absent
   * from a control plane that does not say: the dashboard then infers it. */
  limit?: SharingLimit;
  /** On rate_limited from a t host's API only: the limit hit is the client's
   * wider network's, which others there share (ADR-0014 §5.2). */
  scope?: 'network';
}

// ---- sharing (ADR-0010; docs/design/sharing-api.md) ----

/** terminal.viewer is Can view, terminal.typist Can type; app.user is an
 * app's Can use (ADR-0013). */
export type ShareRole = 'terminal.viewer' | 'terminal.typist' | 'app.user';

export type ShareState =
  | 'invited'
  | 'accepted'
  | 'active'
  | 'declined'
  | 'cancelled'
  | 'invite_expired'
  | 'revoked'
  | 'left'
  | 'expired'
  | 'ended';

export type EndReason =
  | 'resource_gone'
  | 'machine_removed'
  | 'lost_on_machine'
  | 'owner_disabled'
  | 'grantee_disabled'
  | 'sharing_off';

/**
 * One share as its owner or its grantee sees it (share_item). Every name,
 * email, alias, label and provider in it comes from an identity provider or
 * another user: display text only, never markup or part of a URL.
 */
export interface ShareItem {
  id: string;
  machine_id: string;
  machine_alias?: string;
  /** A terminal's ID (trm_) or an app's (app_). */
  resource: string;
  resource_label?: string;
  /** An app share's port and address family, as the owner's machine last
   * reported them (the guest's frame needs them for init): to the owner,
   * and to the grantee only while the share is active. */
  upstream?: { port: number; family: Family };
  role: ShareRole;
  state: ShareState;
  /** Seconds the grant lives once given. */
  lifetime: number;
  created_at: number;
  invite_expires_at: number;
  /** The address an invitation is bound to (the owner's view only). */
  email?: string;
  /** The invitation was bound to an address under a session the control
   * plane kept (either side): accepting it gives access, with no confirm
   * by the owner, unless another account holds the address too (ADR-0010
   * §18). */
  addressed?: boolean;
  /** The owner's notice that this active share was given on its
   * acceptance, until dismissed (the owner's view only). */
  joined_notice?: boolean;
  owner_id: string;
  owner_name: string;
  owner_email?: string;
  owner_provider: string;
  grantee_id?: string;
  grantee_name?: string;
  grantee_email?: string;
  grantee_provider?: string;
  /** When the grantee's account was created. */
  grantee_since?: number;
  /** When access ends, once active. */
  not_after?: number;
  /** An active app share whose guests are paused: another program serves
   * the app's port (ADR-0013 §5.2), until the owner continues sharing or
   * the pinned program is back. To both parties. */
  held?: 'listener_changed';
  ended_at?: number;
  end_reason?: EndReason;
}

/** A terminal with Can view or Can type, or an app with Can use: any other
 * pairing is bad_request. */
export interface ShareCreateRequest {
  machine_id: string;
  resource: string;
  role: ShareRole;
  lifetime?: number;
  email?: string;
}

/** What the owner's confirm screen showed: the control plane gives access
 * only if the share still matches it. */
export interface ShareConfirmRequest {
  grantee_id: string;
  role: ShareRole;
  lifetime: number;
}

export interface ShareCreateResponse {
  share: ShareItem;
  /** The link token: given once, here. */
  token: string;
}

export interface ShareResponse {
  share: ShareItem;
}

export interface ShareListResponse {
  shares: ShareItem[];
}

/** Shared with me. invitations_total counts every invitation addressed to
 * the user, the list holding the newest 20 of them (sharing-api.md §4). */
export interface SharedListResponse extends ShareListResponse {
  invitations_total: number;
}

/** An invitation named by its link token, or by its ID (one addressed to
 * the user's verified email): exactly one of the two. */
export type InvitationRef = { token: string } | { share_id: string };

export interface PresenceEntry {
  resource: string;
  /** Absent, with name, for an attachment the control plane does not name
   * (anyone but the owner and the resource's active grantees, §6). */
  user_id?: string;
  /** A terminal's: control or view; an app's: use (ADR-0013 §9.1). */
  mode: 'control' | 'view' | 'use';
  /** As the control plane knows the user: untrusted display text. */
  name?: string;
}

export interface PresenceResponse {
  online: boolean;
  attached_by: PresenceEntry[];
  /** GET /__lem/tab/presence in the owner's own tab only: the resource's
   * active shares (ADR-0014 §7.3). */
  shares?: TabShare[];
}

/** One active share of the owner's tab's resource: what Stop sharing
 * names, and grantee_id, which a presence entry's user_id ties to it. */
export interface TabShare {
  id: string;
  grantee_id: string;
  grantee_name?: string;
  role: ShareRole;
  state: 'active';
}

export type ReportReason =
  'phishing' | 'malware' | 'csam' | 'copyright' | 'spam' | 'impersonation' | 'harassment' | 'other';

export interface ReportCreateRequest {
  share_id: string;
  reason: ReportReason;
  text?: string;
}

export interface ReportCreateResponse {
  id: string;
}

/** A workspace tab as the CP keeps it: its own ID and the resource it
 * shows, never a name (the inventory has those). */
export type WorkspaceTabDoc =
  | { id: string; machine_id: string; kind: 'terminal'; ref: string }
  | { id: string; machine_id: string; kind: 'app'; ref: string };

/** The workspace document of version 1 (workspace_state): the same on every
 * device. This build keeps it unless the deployment turns version 2 on. */
export interface WorkspaceStateV1 {
  v: 1;
  tabs: WorkspaceTabDoc[];
  layout: 'single' | 'split' | 'stack';
  /** The tab in each pane, by its ID; '' for an empty pane. */
  panes: [string, string];
  focus: 0 | 1;
}

/** A pane of version 2: a view of one resource, shared when share_id is set. */
export type WorkspacePaneDoc =
  | { id: string; machine_id: string; kind: 'terminal'; ref: string; share_id?: string }
  | { id: string; machine_id: string; kind: 'app'; ref: string; share_id?: string };

/** One node of a workspace's split tree, in pre-order (ADR-0015 §4.2). */
export interface WorkspaceCellDoc {
  workspace: number;
  parent?: number;
  weight: number;
  split?: 'row' | 'column';
  pane?: string;
}

/** The workspace document of version 2 (ADR-0015 §4.2): what this build
 * keeps where the deployment turns it on (me.response panes); otherwise it
 * never adopts or writes over one (runtime/workspace-format.ts). */
export interface WorkspaceStateV2 {
  v: 2;
  workspaces: { id: string; name?: string }[];
  panes: WorkspacePaneDoc[];
  cells: WorkspaceCellDoc[];
}

/** What the control plane may store and answer: either version. */
export type WorkspaceState = WorkspaceStateV1 | WorkspaceStateV2;

export interface WorkspaceResponse {
  /** Whose document this is: the session's user. */
  user_id: string;
  revision: number;
  state: WorkspaceState;
}

export interface WorkspacePutResponse {
  revision: number;
}

/** PUT /v1/workspace's 409: the problem, and what is stored. */
export interface WorkspaceConflict {
  type: 'about:blank';
  title: string;
  status: 409;
  code: 'conflict';
  user_id: string;
  revision: number;
  state: WorkspaceState;
}

/** The http messages api/client.ts decodes, by schema name. */
// ---- own tabs (ADR-0014): the t host's tab API, which only the tab shell calls ----

export interface TabNonceResponse {
  nonce: string;
}

/** The key's public JWK, as WebCrypto exports it. */
export interface TabJwk {
  kty: string;
  crv: string;
  x: string;
  y: string;
  ext?: boolean;
  key_ops?: string[];
}

/** The exchange (code, o, jwk, sig), or the burn of a code with no record
 * of its open in this browser (code alone). */
export type TabSessionRequest = { code: string } | { code: string; o: string; jwk: TabJwk; sig: string };

export interface TabTokenRequest {
  nonce: string;
  jkt: string;
  sig: string;
}

/** Why a tab session ended, or rekeyed for a key it held before. */
export type TabEnd = 'signed_out' | 'expired' | 'share_ended' | 'gone' | 'replaced' | 'rekeyed';

export type TabTokenResponse = { state: 'live'; token: string; expires_in: number } | { state: TabEnd };

export interface TabMeResponse {
  user_id: string;
  /** The resource's owner, in a guest's tab too: a presence line whose
   * user_id equals it is the owner. */
  owner_id: string;
  machine_id: string;
  resource: string;
  kind: 'terminal' | 'app';
  upstream?: { port: number; family: Family };
  engine_version?: string;
  resource_label?: string;
  machine_alias?: string;
  account_name: string;
  share_id?: string;
  role?: ShareRole;
  owner_name?: string;
  held?: 'listener_changed';
  copy: 'off' | 'ask' | 'allow';
}

export interface TabConnectionCreateRequest {
  fp_b: string;
  transport: Transport;
  /** ConnectionCreateRequest's, signed after transport when present. */
  replaces?: string;
  nonce: string;
  jkt: string;
  sig: string;
}

export interface TabRevokeRequest {
  nonce: string;
  jkt: string;
  sig: string;
}

export interface HttpBodies {
  'tab.nonce.response': TabNonceResponse;
  'tab.token.response': TabTokenResponse;
  'tab.me.response': TabMeResponse;
  'me.response': MeResponse;
  'machine.list.response': MachineListResponse;
  'resource.list.response': ResourceListResponse;
  'connection.create.response': ConnectionCreateResponse;
  'operation.create.response': OperationCreateResponse;
  'enrollment.lookup.response': EnrollmentLookupResponse;
  'session.list.response': SessionListResponse;
  'relay.usage.response': RelayUsageResponse;
  'workspace.response': WorkspaceResponse;
  'workspace.put.response': WorkspacePutResponse;
  'workspace.conflict': WorkspaceConflict;
  'share.create.response': ShareCreateResponse;
  'share.response': ShareResponse;
  'share.list.response': ShareListResponse;
  'shared.list.response': SharedListResponse;
  'presence.response': PresenceResponse;
  'report.create.response': ReportCreateResponse;
  'tab.create.response': TabCreateResponse;
  'tab.resolve.response': TabResolveResponse;
  problem: Problem;
}

// ---- signaling ----

interface Envelope {
  v: 1;
  id: string;
}

export type SignalingIn = Envelope &
  (
    | { type: 'connection.offer'; cid: string; sdp: string; hp: string }
    | { type: 'connection.ice'; cid: string; candidate: string }
    | { type: 'connection.error'; cid: string; code: 'rejected' }
    | { type: 'connection.established'; cid: string }
    | { type: 'connection.closed'; cid: string; reason: 'lease' | 'revoked' | 'peer' | 'failed' }
    /** The CP took connection.restart (ADR-0017): the fresh ICE servers;
     * the host's new offer follows. */
    | { type: 'connection.restarting'; cid: string; ice_servers: IceServer[] }
    /** The host said the connection's ICE went disconnected (ADR-0017 §2,
     * trigger c): a reason to ask for a restart, nothing more. */
    | { type: 'connection.disconnected'; cid: string }
    | {
        type: 'operation.result';
        machine_id: string;
        key: string;
        op_id?: string;
        state: OpState;
        target?: Target;
        error?: OpError;
        /** app.discover's answer, sealed to the request's reply_key (api/discover.ts). */
        sealed?: string;
      }
    | { type: 'heartbeat'; ts: number }
    /** A tab's socket only (ADR-0014 §5.2): its first frame, a nonce for
     * this socket. */
    | { type: 'tab.challenge'; nonce: string }
    /** A tab's socket only: the owner lowered program copy (ADR-0014 §9). */
    | { type: 'tab.copy'; copy: 'off' | 'ask' }
  );

export type SignalingOut =
  /** A tab's socket only: the answer to tab.challenge. */
  | { type: 'tab.auth'; jkt: string; sig: string }
  | { type: 'connection.open'; cid: string }
  /** An ICE restart of an established connection this page opened
   * (ADR-0017). */
  | { type: 'connection.restart'; cid: string }
  | { type: 'connection.answer'; cid: string; sdp: string }
  | { type: 'connection.ice'; cid: string; candidate: string }
  | {
      type: 'connection.client_error';
      cid: string;
      code: 'host_identity_check_failed' | 'answer_fingerprint_mismatch';
    }
  | { type: 'heartbeat'; ts: number };

// ---- frame channel ----

export type FrameIn =
  | { v: 1; t: 'ready'; build: string }
  | { v: 1; t: 'fp'; fp_b: string }
  | { v: 1; t: 'answer'; cid: string; sdp: string }
  | { v: 1; t: 'ice'; cid: string; candidate: string }
  /** Display only; disconnected is a hint (ADR-0017 §2), never a restart. */
  | {
      v: 1;
      t: 'state';
      cid: string;
      s: 'open' | 'disconnected' | 'closed' | 'failed';
      path?: 'direct' | 'relay';
    }
  | { v: 1; t: 'copy_ask' }
  | { v: 1; t: 'copy_supported' }
  /** A terminal's window took the keys or lost them (ADR-0015 §6.6). */
  | { v: 1; t: 'keys'; has: boolean }
  /** A terminal's pane-mode chord (ADR-0015 §6.4): it carries nothing. */
  | { v: 1; t: 'focus_out' }
  /** A view frame's size: the owner's window, in cells, each 2..1000
   * (ADR-0010 §16 item 19). Display only. */
  | { v: 1; t: 'view_size'; cid: string; cols: number; rows: number }
  /** A view frame's stream ended: refused before the engine's SYN reply,
   * or ended after it. Display only. */
  | { v: 1; t: 'stream_end'; cid: string; reason: 'refused' | 'ended' }
  /** An app frame's word of whether its content frame has shown a
   * document yet. Display only, and forgeable by the app's script: never
   * acted on but to show a hint. */
  | { v: 1; t: 'content'; s: 'loading' | 'loaded' | 'failed' }
  | { v: 1; t: 'cleared' }
  | { v: 1; t: 'clear_failed' };

export type FrameInit =
  | {
      v: 1;
      t: 'init';
      kind: 'terminal';
      user_id: string;
      machine_id: string;
      resource_id: string;
      /** Whether the machine's engine takes touch scroll, by its version;
       * absent when the version cannot tell (ADR-0004 §4.1.3). */
      scroll?: boolean;
      /** Whether this browser lets programs on the machine copy to its
       * clipboard (OSC 52; ADR-0003 §9.1). */
      copy?: boolean;
      /** Program copy is Off for the machine in this browser: the frame's
       * terminal SYN declines copies, so the engine watches nothing for it. */
      copy_off?: boolean;
    }
  | {
      v: 1;
      t: 'init';
      kind: 'app';
      user_id: string;
      machine_id: string;
      resource_id: string;
      upstream: { port: number; family: Family };
      /** The content frame's first path and query, which only the tab
       * shell sends, after its interstitial's click (ADR-0014 §3.2, §6). */
      path?: string;
    };

export type FrameOut =
  | FrameInit
  | { v: 1; t: 'prepare' }
  | {
      v: 1;
      t: 'offer';
      cid: string;
      sdp: string;
      ice_servers: IceServer[];
      transport: Transport;
      /** A guest's view permit (runtime/connection.ts offerMode): the
       * frame's terminal stream watches only. Absent: control. */
      mode?: 'view';
    }
  /** An ICE restart of the open connection (ADR-0017): the host's new
   * offer, after D's checks, and the fresh servers. */
  | { v: 1; t: 'restart'; cid: string; sdp: string; ice_servers: IceServer[] }
  | { v: 1; t: 'ice'; cid: string; candidate: string }
  | { v: 1; t: 'close'; cid: string; reason: 'user' | 'host' | 'revoked' | 'signout' | 'error' }
  /** paused: a tab's Program copy switch is off (ADR-0014 §9); allow and
   * off are the mode underneath. */
  | { v: 1; t: 'copy'; allow: boolean; off?: boolean; paused?: boolean }
  | { v: 1; t: 'clear' }
  | { v: 1; t: 'focus' };

// ---- operation documents ----

export type OperationDoc =
  | {
      kind: 'terminal.create';
      key: string;
      target: { kind: 'machine'; id: string };
      args: { label: string; cols: number; rows: number; cwd?: string };
    }
  | {
      kind: 'terminal.stop';
      key: string;
      target: { kind: 'terminal'; id: string };
      args: Record<string, never>;
    }
  | {
      kind: 'app.create';
      key: string;
      target: { kind: 'machine'; id: string };
      args: { label: string; port: number; addr?: '127.0.0.1' | '::1'; listener_uid?: number | 'none' };
    }
  | { kind: 'app.delete'; key: string; target: { kind: 'app'; id: string }; args: Record<string, never> }
  | {
      kind: 'app.discover';
      key: string;
      target: { kind: 'machine'; id: string };
      args: { reply_key: string };
    }
  | {
      kind: 'terminal.rename';
      key: string;
      target: { kind: 'terminal'; id: string };
      args: { label: string };
    }
  | { kind: 'app.rename'; key: string; target: { kind: 'app'; id: string }; args: { label: string } };
