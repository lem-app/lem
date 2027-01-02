// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A value gets one of these types only after lem-wire.js validated it against
// internal/protocol/wire/schema.json; keep the two in step.

export type Transport = 'auto' | 'relay';
export type Family = 'v4' | 'v6';
export type OpState = 'queued' | 'running' | 'succeeded' | 'failed';

export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

export type ResourceRef = { kind: 'terminal'; id: string } | { kind: 'app'; id: string };
export type ServiceRef = { kind: 'service'; id: string };
export type Target = ResourceRef | ServiceRef | { kind: 'machine'; id: string };

export interface ServiceItem {
  ref: ServiceRef;
  label: string;
  name?: string;
  recovered?: boolean;
  created_at: number;
  updated_at: number;
  upstream: { kind: 'loopback'; port: number; family: 'v4' | 'v6' };
}

export interface TerminalItem {
  ref: { kind: 'terminal'; id: string };
  label: string;
  // Sealed by the machine; label is then the constant "Terminal" or "App".
  name?: string;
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
  // Sealed by the machine; label is then the constant "Terminal" or "App".
  name?: string;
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
    | 'changed'
    | 'internal'
    | 'expired';
  message: string;
  retryable: boolean;
  listener?: { uid: number; user?: string } | 'none';
}

export interface MeResponse {
  user: { id: string; issuer: string; email?: string; name: string };
  tenant: { id: string; name: string };
  step_up_fresh: boolean;
  cp_origin: string;
  session_id?: string;
  notices?: MachineNotice[];
  notices_more?: boolean;
  latest_engine_version?: string;
  sharing?: boolean;
  app_sharing?: boolean;
  // This deployment offers Lock. It says nothing of whether a machine has it on.
  lock?: boolean;
  own_tab?: boolean;
  agent_view?: boolean;
  // Read through session/trust.ts alone.
  short_session?: { ends_at: number };
  // The control plane's half of the key the last screens are kept under. Only while signed in, in a trusted browser.
  screen_half?: string;
  // The names of machines and workspaces and the layout go to it sealed (machine/sealed-account.ts).
  sealed_names?: boolean;
}

export type SharingLimit =
  | 'invitations_per_day'
  | 'invitations_pending'
  | 'shares'
  | 'people_per_resource'
  | 'guest_connections'
  | 'guest_connections_per_person';

export interface MachineNotice {
  seq: number;
  kind: 'added' | 'rekeyed';
  machine_id: string;
  alias: string;
  current_alias?: string;
  at: number;
  network?: string;
}

export interface SessionListResponse {
  provider: string;
  sessions: SessionInfo[];
  machine_changes?: MachineNotice[];
  machine_changes_more?: boolean;
  connected?: string[];
}

export interface SessionInfo {
  session_id: string;
  signed_in_at: number;
  network?: string;
  agent?: string;
  current: boolean;
  short?: boolean;
}

export interface MachineSummary {
  machine_id: string;
  alias: string;
  status: 'active' | 'revoked';
  online: boolean;
  key_version: number;
  last_seen?: number;
  // Printable ASCII, display text.
  engine_version?: string;
  removed_by?: 'machine';
  // It came back with an older copy's state, and asks nothing of the others until its owner says that it was them.
  held?: true;
  // Online, and lets nobody in: a newer engine than the one that runs wrote its state.
  outdated?: true;
  key?: { alg: string; key_id: string };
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
  // What the program that holds the machine's terminals, left running from an older release, cannot do.
  terminals_lack?: string[];
  // What there is between the owner's machines. access_rev is the state of both lists that a change names.
  access_rev?: string;
  machine_grants?: (MachineGrantItem & { ending?: true })[];
  links?: LinkItem[];
  // The machines connected to its services now.
  attached?: { resource: string; machine: string }[];
  services?: ServiceItem[];
}

// The services among the resources, as the control plane sends them.
export interface ResourceListAnswer extends Omit<ResourceListResponse, 'resources' | 'unknown' | 'services'> {
  resources: (InventoryItem | ServiceItem)[];
  unknown: (ResourceRef | ServiceRef)[];
}

// A machine by the ID of its key.
export interface PinnedMachine {
  machine: string;
  key_version: number;
  alg: string;
  key_id: string;
}

export type MachineGrantee = ({ kind: 'machine' } & PinnedMachine) | { kind: 'network' };

export interface MachineGrantItem {
  id: string;
  resource: string;
  grantee: MachineGrantee;
  not_after: number;
}

export interface LinkItem {
  id: string;
  // By its ID alone it is the machine under the key that the network's list has for it.
  host: PinnedMachine | { machine: string };
  resource: string;
  listen?: { port: number; kind: string };
  not_after: number;
  name?: string;
  state?: LinkState;
  // The name opened: machine/service, as they are typed.
  label?: string;
}

export type LinkState = 'connected' | 'port_in_use' | 'no_port' | 'changed';

export type ConnectionCreateRequest = {
  user_id: string;
  machine_id: string;
  fp_b: string;
  transport: Transport;
  replaces?: string;
} & ({ resource: string; share_id?: string } | { sessions: true });

export interface TabCreateRequest {
  user_id: string;
  machine_id: string;
  resource: string;
  share_id?: string;
  copy?: 'off' | 'ask' | 'allow';
  // b = base64url(SHA-256(o ‖ jkt)).
  binding: string;
  open_id: string;
}

export interface TabCreateResponse {
  url: string;
}

export interface TabResolveResponse {
  machine_id: string;
  resource: string;
  share_id?: string;
}

export interface ConnectionCreateResponse {
  cid: string;
  permit: string;
  host_key: HostKey;
  ice_servers: IceServer[];
  relay?: 'exhausted' | 'unavailable';
  mode?: 'control' | 'view';
}

// The machine's key as the control plane holds it: what a connection's offer and an operation's
// answer are checked against.
export interface HostKey {
  pub: string;
  key_version: number;
}

// The first message in the link ceremony, relayed as it came: the machine's.
export interface LinkHello {
  kind: 'machine';
  keys: string;
  mac: string;
  sealed: string;
}

// The machine id and key version the control plane fixed for a machine this user adds, and the
// name it gave it.
export interface LinkClaim {
  machine_id: string;
  key_version: number;
  alias: string;
}

export interface RelayPoolUsage {
  used: number;
  allowance: number;
}

export interface RelayUsageResponse {
  own?: RelayPoolUsage;
  shared?: RelayPoolUsage;
  machines?: RelayPoolUsage;
  resets_at: number;
}

export interface OperationCreateRequest {
  machine_id: string;
  key: string;
  request: string;
  lock?: string;
  recent?: true;
}

// The plaintext of a sealed reply: the machine's one answer to one request.
export interface OperationReply {
  key?: string;
  state: OpState;
  op_id?: string;
  target?: Target;
  error?: OpError;
  discovery?: unknown;
  rev?: string;
}

export interface OperationCreateResponse {
  key: string;
}

// A request for the machine's secret: epk, this page's key for the one request.
export interface SecretCreateRequest {
  machine_id: string;
  key: string;
  epk: string;
  lock?: string;
}

// host_key: what the machine's signed answer is checked against.
export interface SecretCreateResponse {
  key: string;
  host_key: HostKey;
}

export interface LockCreateRequest {
  machine_id: string;
  key: string;
  request: string;
  names?: true;
  machines?: true;
  roster?: RosterPlace;
}

// seq 0, and no head, for none.
export interface RosterPlace {
  seq: number;
  head?: string;
}

export type LockCreateResponse = SecretCreateResponse;

// Why a machine with Lock on refused. Signed by nobody: a hint of what to ask next.
export type LockCode =
  | 'pass_required'
  | 'pass_ended'
  | 'machine_behind'
  | 'browser_behind'
  | 'clock'
  | 'ask_again'
  | 'unreadable'
  | 'unwritable';

// What a machine holds of Lock, as it signed it.
export interface LockReport {
  state: 'off' | 'on' | 'joining' | 'unreadable' | 'unwritable';
  key: string;
  lock_id?: string;
  head?: string;
  seq?: number;
  first?: string;
  genesis?: string;
  changes?: string[];
  more?: true;
  refused?: 'fork' | 'gap' | 'refused' | 'ended' | 'unreadable' | 'unwritable';
  shares?: LockShare[];
  shares_cut?: true;
  reads?: number;
  names_key?: string;
  machine_grants?: HeldGrant[];
  machine_grants_cut?: true;
  links?: HeldLink[];
  links_cut?: true;
  roster_seq?: number;
  roster_head?: string;
  roster?: string;
  roster_refused?: 'fork' | 'gap' | 'refused' | 'unreadable' | 'unwritable';
}

// As the machine signs them. Ended, neither lets anybody in until the owner proves it again.
export type HeldGrant = MachineGrantItem & { ended?: true };
export type HeldLink = LinkItem & { ended?: true };

export interface LockShare {
  id: string;
  resource: string;
  grantee: string;
  role: ShareRole;
  not_after: number;
  held?: 'listener_changed';
  ended?: true;
}

// Changes for a machine.
export interface LockTake {
  head: string;
  first?: string;
  genesis?: string;
  changes: string[];
  names_key?: string;
  roster?: string;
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
  | 'machine_locked'
  | 'unknown_key';

export interface Problem {
  type: 'about:blank';
  title: string;
  status: number;
  code: ProblemCode;
  // Untrusted display text.
  contact?: string;
  limit?: SharingLimit;
  scope?: 'network';
}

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

// Every name, email, alias, label and provider in it comes from an identity provider or
// another user: display text only, never markup or part of a URL.
export interface ShareItem {
  id: string;
  machine_id: string;
  machine_alias?: string;
  resource: string;
  resource_label?: string;
  upstream?: { port: number; family: Family };
  role: ShareRole;
  state: ShareState;
  lifetime: number;
  created_at: number;
  invite_expires_at: number;
  email?: string;
  addressed?: boolean;
  joined_notice?: boolean;
  owner_id: string;
  owner_name: string;
  owner_email?: string;
  owner_provider: string;
  grantee_id?: string;
  grantee_name?: string;
  grantee_email?: string;
  grantee_provider?: string;
  grantee_since?: number;
  not_after?: number;
  held?: 'listener_changed';
  ended_at?: number;
  end_reason?: EndReason;
}

export interface ShareCreateRequest {
  machine_id: string;
  resource: string;
  role: ShareRole;
  lifetime?: number;
  email?: string;
  /** What the guests see it as. Not sealed: the control plane reads it, as they do. */
  shared_name?: string;
}

export interface ShareConfirmRequest {
  grantee_id: string;
  role: ShareRole;
  lifetime: number;
}

export interface ShareCreateResponse {
  share: ShareItem;
  token: string;
}

export interface ShareResponse {
  share: ShareItem;
}

export interface ShareListResponse {
  shares: ShareItem[];
}

export interface SharedListResponse extends ShareListResponse {
  invitations_total: number;
}

export type InvitationRef = { token: string } | { share_id: string };

export interface PresenceEntry {
  resource: string;
  user_id?: string;
  mode: 'control' | 'view' | 'use';
  // Untrusted display text.
  name?: string;
}

export interface PresenceResponse {
  online: boolean;
  attached_by: PresenceEntry[];
  shares?: TabShare[];
}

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

// Never a name: the inventory has those.
export type WorkspaceTabDoc =
  | { id: string; machine_id: string; kind: 'terminal'; ref: string }
  | { id: string; machine_id: string; kind: 'app'; ref: string };

export interface WorkspaceStateV1 {
  v: 1;
  tabs: WorkspaceTabDoc[];
  layout: 'single' | 'split' | 'stack';
  panes: [string, string];
  focus: 0 | 1;
}

export type WorkspacePaneDoc =
  | { id: string; machine_id: string; kind: 'terminal'; ref: string; share_id?: string }
  | { id: string; machine_id: string; kind: 'app'; ref: string; share_id?: string };

export interface WorkspaceCellDoc {
  workspace: number;
  parent?: number;
  weight: number;
  split?: 'row' | 'column';
  pane?: string;
  away?: number;
}

export interface WorkspaceStateV2 {
  v: 2;
  workspaces: { id: string; name?: string }[];
  panes: WorkspacePaneDoc[];
  cells: WorkspaceCellDoc[];
}

export type WorkspaceState = WorkspaceStateV1 | WorkspaceStateV2;

export interface WorkspaceResponse {
  user_id: string;
  revision: number;
  state: WorkspaceState;
}

export interface WorkspacePutResponse {
  revision: number;
}

export interface WorkspaceConflict {
  type: 'about:blank';
  title: string;
  status: 409;
  code: 'conflict';
  user_id: string;
  revision: number;
  state: WorkspaceState;
}

/** base64url of bytes only the user's browsers can open. */
export interface SealedDocument {
  revision: number;
  sealed: string;
}

/** A document is absent until it is first written, `wraps` until `names` is. */
export interface SealedResponse {
  user_id: string;
  names?: SealedDocument;
  workspace?: SealedDocument;
  wraps?: string;
  /** Generations of the replaced keys still kept: `/v1/sealed/replaced/{generation}`. */
  replaced?: number[];
}

/** `wraps` goes with `names`, always and only. Stored whole or not at all. */
export type SealedPutRequest = Omit<SealedResponse, 'replaced'>;

export interface SealedPutResponse {
  names_revision?: number;
  workspace_revision?: number;
}

export interface SealedConflict extends SealedResponse {
  type: 'about:blank';
  title: string;
  status: 409;
  code: 'conflict';
}

export interface TabNonceResponse {
  nonce: string;
}

export interface TabJwk {
  kty: string;
  crv: string;
  x: string;
  y: string;
  ext?: boolean;
  key_ops?: string[];
}

export type TabSessionRequest =
  { code: string } | { code: string; o: string; jwk: TabJwk; sig: string; run?: string };

export interface TabTokenRequest {
  nonce: string;
  jkt: string;
  sig: string;
  run?: string;
}

export type TabEnd = 'signed_out' | 'expired' | 'share_ended' | 'gone' | 'replaced' | 'rekeyed';

export type TabTokenResponse =
  { state: 'live'; token: string; expires_in: number; rekeyed_from?: string } | { state: TabEnd };

export interface TabMeResponse {
  user_id: string;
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
  replaces?: string;
  nonce: string;
  jkt: string;
  sig: string;
  run?: string;
}

export interface TabRevokeRequest {
  nonce: string;
  jkt: string;
  sig: string;
  run?: string;
}

export interface HttpBodies {
  'tab.nonce.response': TabNonceResponse;
  'tab.token.response': TabTokenResponse;
  'tab.me.response': TabMeResponse;
  'me.response': MeResponse;
  'machine.list.response': MachineListResponse;
  'resource.list.response': ResourceListAnswer;
  'connection.create.response': ConnectionCreateResponse;
  'operation.create.response': OperationCreateResponse;
  'secret.create.response': SecretCreateResponse;
  'lock.create.response': LockCreateResponse;
  'session.list.response': SessionListResponse;
  'relay.usage.response': RelayUsageResponse;
  'workspace.response': WorkspaceResponse;
  'workspace.put.response': WorkspacePutResponse;
  'workspace.conflict': WorkspaceConflict;
  'sealed.response': SealedResponse;
  'sealed.put.response': SealedPutResponse;
  'sealed.conflict': SealedConflict;
  'share.create.response': ShareCreateResponse;
  'share.response': ShareResponse;
  'share.list.response': ShareListResponse;
  'shared.list.response': SharedListResponse;
  'presence.response': PresenceResponse;
  'report.create.response': ReportCreateResponse;
  'tab.create.response': TabCreateResponse;
  'tab.resolve.response': TabResolveResponse;
  'link.hello.response': LinkHello;
  'link.claim.response': LinkClaim;
  problem: Problem;
}

interface Envelope {
  v: 1;
  id: string;
}

export type SignalingIn = Envelope &
  (
    | { type: 'connection.offer'; cid: string; sdp: string; hp: string }
    | { type: 'connection.ice'; cid: string; candidate: string }
    | { type: 'connection.error'; cid: string; code: 'rejected'; lock?: LockCode }
    | { type: 'connection.established'; cid: string }
    | {
        type: 'connection.closed';
        cid: string;
        reason: 'lease' | 'revoked' | 'peer' | 'failed';
        lock?: LockCode;
      }
    | { type: 'connection.restarting'; cid: string; ice_servers: IceServer[] }
    // A reason to ask for a restart, nothing more.
    | { type: 'connection.disconnected'; cid: string }
    | {
        type: 'operation.result';
        machine_id: string;
        key: string;
        // A sealed answer from the machine; the clear members only from an engine too old to seal,
        // which takes machine.update alone.
        sealed?: string;
        sig?: string;
        op_id?: string;
        state?: OpState;
        target?: Target;
        error?: OpError;
        // Alone: the machine did not take the request.
        lock?: LockCode;
      }
    | {
        type: 'secret.result';
        machine_id: string;
        key: string;
        sealed: string;
        epoch: number;
        sig: string;
        lock?: undefined;
      }
    | { type: 'secret.result'; machine_id: string; key: string; lock: LockCode }
    | { type: 'lock.result'; machine_id: string; key: string; sealed: string; sig: string }
    | { type: 'heartbeat'; ts: number }
    | { type: 'tab.challenge'; nonce: string }
    | { type: 'tab.copy'; copy: 'off' | 'ask' }
  );

export type SignalingOut =
  | { type: 'tab.auth'; jkt: string; sig: string; run?: string }
  | { type: 'connection.open'; cid: string }
  | { type: 'connection.restart'; cid: string }
  | { type: 'connection.answer'; cid: string; sdp: string; lock?: string }
  | { type: 'connection.ice'; cid: string; candidate: string }
  | {
      type: 'connection.client_error';
      cid: string;
      code: 'host_identity_check_failed' | 'answer_fingerprint_mismatch';
    }
  | { type: 'heartbeat'; ts: number };

// A terminal's last screen as its frame sealed it: nothing in the dashboard opens it.
export interface SavedScreen {
  // When, in Unix milliseconds.
  at: number;
  sealed: string;
}

export type FrameIn =
  | { v: 1; t: 'screen_keep'; at: number; sealed?: string }
  | { v: 1; t: 'ready'; build: string }
  | { v: 1; t: 'fp'; fp_b: string }
  | { v: 1; t: 'answer'; cid: string; sdp: string }
  | { v: 1; t: 'ice'; cid: string; candidate: string }
  // Display only; disconnected is a hint, never a restart.
  | {
      v: 1;
      t: 'state';
      cid: string;
      s: 'open' | 'disconnected' | 'closed' | 'failed';
      path?: 'direct' | 'relay';
    }
  | { v: 1; t: 'copy_ask' }
  | { v: 1; t: 'copy_supported' }
  | { v: 1; t: 'kept'; on: boolean }
  | { v: 1; t: 'keys'; has: boolean }
  | { v: 1; t: 'focus_out' }
  | { v: 1; t: 'view_size'; cid: string; cols: number; rows: number }
  | { v: 1; t: 'stream_end'; cid: string; reason: 'refused' | 'ended' }
  // Forgeable by the app's script: never acted on but to show a hint.
  | { v: 1; t: 'content'; s: 'loading' | 'loaded' | 'failed' }
  // Says only that the frame's document runs; an app's script can send or withhold it.
  | { v: 1; t: 'pong' }
  | { v: 1; t: 'cleared' }
  | { v: 1; t: 'clear_failed' };

// A link to the machine itself the user pressed in a terminal frame: port, app path and fragment only.
// What the dashboard says of a page a terminal's program asked to have opened.
export type OpenState = 'shown' | 'refused' | 'closed';

export interface FrameLink {
  v: 1;
  t: 'link';
  port: number;
  path?: string;
  hash?: string;
}

// A page of an app: its path and query (app_path), and its fragment (app_hash).
export interface AppPage {
  path: string;
  hash?: string;
}

// A terminal frame's speed figures, in whole milliseconds: durations only, kept in the frame's
// memory, sent only to answer timings_ask.
export interface Timing {
  n: number;
  p50: number;
  p95: number;
}

// The frame's own opening, a duration a step; a step not yet known is absent.
export interface Opening {
  files?: number;
  signal?: number;
  connect?: number;
  screen?: number;
}

export interface TerminalTimings {
  r: 'xterm' | 'rows';
  key: Timing;
  open: Timing;
  back: Timing;
  opening?: Opening;
}

// The coding agents Lem has a plugin for, by the names their sessions have.
export type AgentId = 'claude-code' | 'opencode';

// What a terminal's frame is asked to start; it types one of its own lines, or nothing.
export type AgentStart = 'start' | 'resume' | 'wait' | 'hold';

// What the pane's bar shows of the coding agent in its terminal.
export type AgentLayout = 'agent' | 'terminal' | 'both';
export interface AgentBar {
  state: 'none' | 'idle' | 'busy' | 'waiting' | 'ended' | 'reconnecting';
  // asking: the Agent view, with the terminal shown while the agent asks in it.
  layout: AgentLayout | 'asking';
  // The key of the session it is of, where the machine gave one.
  session?: string;
}

// A machine's live agent sessions as its frame tells them, or why it has none to tell.
export interface SessionRow {
  terminal: string;
  title: string;
  folder: string;
  state: 'idle' | 'working' | 'blocked';
  since: number;
  // The session's key and every terminal that shows it, terminal the first: only where every pane was
  // asked for.
  session?: string;
  terminals?: string[];
}
export type SessionsSaid =
  { s: 'list'; sessions: SessionRow[]; more: boolean; agents?: AgentId[] } | { s: 'cannot' | 'ended' };

export type FrameInit =
  | {
      v: 1;
      t: 'init';
      kind: 'terminal';
      user_id: string;
      machine_id: string;
      resource_id: string;
      scroll?: boolean;
      copy?: boolean;
      copy_off?: boolean;
      rows?: boolean;
      look?: TermLook;
    }
  | {
      v: 1;
      t: 'init';
      kind: 'app';
      user_id: string;
      machine_id: string;
      resource_id: string;
      upstream: { port: number; family: Family };
      path?: string;
      hash?: string;
      page_key?: string;
    };

// How this browser draws terminals (schema type term_look).
export interface TermLook {
  bg: string;
  fg: string;
  cursor: string;
  sel: string;
  ansi: string[];
  font?: string;
  size?: number;
  lh: number;
  weight: number;
  pad: number;
  shape: 'block' | 'bar' | 'underline';
  agent?: AgentLook;
}

// How a terminal's Agent view is drawn: the app's light or dark, or the terminal's colours; its
// text size; whether code is in the terminal's font.
export interface AgentLook {
  scheme: 'light' | 'dark' | 'terminal';
  size: number;
  mono: boolean;
}

export type FrameOut =
  | FrameInit
  | { v: 1; t: 'look'; look: TermLook }
  | { v: 1; t: 'prepare' }
  | {
      v: 1;
      t: 'offer';
      cid: string;
      sdp: string;
      ice_servers: IceServer[];
      transport: Transport;
      mode?: 'view';
    }
  | { v: 1; t: 'restart'; cid: string; sdp: string; ice_servers: IceServer[] }
  | { v: 1; t: 'ice'; cid: string; candidate: string }
  | { v: 1; t: 'close'; cid: string; reason: 'user' | 'host' | 'revoked' | 'signout' | 'error' }
  | { v: 1; t: 'copy'; allow: boolean; off?: boolean; paused?: boolean }
  | { v: 1; t: 'clear' }
  | { v: 1; t: 'focus' }
  | { v: 1; t: 'ping' }
  | { v: 1; t: 'timings_ask'; reset?: boolean }
  | { v: 1; t: 'files' }
  | { v: 1; t: 'agent_ask' }
  | { v: 1; t: 'agent_start'; do: AgentStart; agent?: AgentId; again?: true; text?: string }
  | { v: 1; t: 'agent_panes'; panes: 'focused' | 'every' }
  | { v: 1; t: 'agent_session'; session: string }
  | { v: 1; t: 'sessions_ask'; on: boolean; panes?: 'every' }
  | { v: 1; t: 'open_answer'; id: string; state: OpenState }
  | { v: 1; t: 'open_return'; id: string; url: string }
  | { v: 1; t: 'screen'; key: string; saved?: SavedScreen }
  | { v: 1; t: 'screen_off' }
  | { v: 1; t: 'agent_push'; endpoint: string; p256dh: string; auth: string; key: string }
  | { v: 1; t: 'agent_unpush'; endpoint: string }
  | { v: 1; t: 'go'; path: string; hash?: string }
  | { v: 1; t: 'agent_layout'; layout: AgentLayout }
  | { v: 1; t: 'overhang'; px: number }
  | {
      v: 1;
      t: 'touch';
      phase: 'start' | 'move' | 'end' | 'cancel';
      x: number;
      y: number;
      dx: number;
      dy: number;
      left?: boolean;
      up?: boolean;
      at: number;
    }
  | {
      v: 1;
      t: 'wheel';
      x: number;
      y: number;
      dx: number;
      dy: number;
      unit: number;
      wx?: number;
      wy?: number;
      left?: boolean;
      up?: boolean;
      shift?: boolean;
      alt?: boolean;
    };

export interface ShareGrantArgs {
  grant_id: string;
  grantee: { kind: 'user'; sub: string };
  not_after: number;
}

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
      args: Record<string, never>;
    }
  | {
      kind: 'terminal.rename';
      key: string;
      target: { kind: 'terminal'; id: string };
      args: { label: string };
    }
  | {
      kind: 'service.create';
      key: string;
      target: { kind: 'machine'; id: string };
      args: { label: string; port: number; addr?: '127.0.0.1' | '::1'; listener_uid?: number | 'none' };
    }
  | { kind: 'service.delete'; key: string; target: ServiceRef; args: Record<string, never> }
  | { kind: 'service.rename'; key: string; target: ServiceRef; args: { label: string } }
  | {
      kind: 'link.grant';
      key: string;
      target: ServiceRef;
      args: { rev: string; grant_id: string; grantee: MachineGrantee; not_after: number; display: string };
    }
  | {
      kind: 'link.set';
      key: string;
      target: { kind: 'machine'; id: string };
      args: {
        rev: string;
        link_id: string;
        host: LinkItem['host'];
        resource: string;
        name: string;
        machine_name: string;
        not_after: number;
        listen?: { port: number; kind: string };
      };
    }
  | {
      kind: 'link.renew';
      key: string;
      target: ServiceRef;
      args: { rev: string; grant_id: string; not_after: number; keep?: true };
    }
  | { kind: 'link.revoke'; key: string; target: ServiceRef; args: { grant_id: string } }
  | {
      kind: 'link.remove';
      key: string;
      target: { kind: 'machine'; id: string };
      args: { link_id: string };
    }
  | { kind: 'app.rename'; key: string; target: { kind: 'app'; id: string }; args: { label: string } }
  // Only to a machine with Lock on, which takes a share from nobody but the owner's browser.
  | {
      kind: 'share.grant';
      key: string;
      target: { kind: 'terminal'; id: string };
      args: ShareGrantArgs & { role: 'terminal.viewer' | 'terminal.typist'; display?: string };
    }
  | {
      kind: 'share.grant';
      key: string;
      target: { kind: 'app'; id: string };
      args: ShareGrantArgs & { role: 'app.user'; repin?: true };
    }
  | {
      kind: 'machine.update';
      key: string;
      target: { kind: 'machine'; id: string };
      // X.Y.Z, without the v.
      args: { version: string };
    }
  | {
      kind: 'terminals.restart';
      key: string;
      target: { kind: 'machine'; id: string };
      args: Record<string, never>;
    }
  | {
      kind: 'lock.start';
      key: string;
      target: { kind: 'machine'; id: string };
      args: { lock_id: string; head: string; genesis: string };
    };
