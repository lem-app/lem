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

package wire

import (
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
)

// The Go side of schema.json. Every type here is registered for its
// channel and message name in codec.go, and TestTypesMatchSchema checks
// member names, optionality and nesting against the schema.
//
// Message types cannot be filled by plain encoding/json: UnmarshalJSON
// returns ErrUseDecode (directly, or promoted from the envelope), because
// encoding/json matches members case-insensitively and accepts unknown
// ones and any version. Use Decode. Binary values
// are base64url strings, IDs are strings in the ratified formats, and
// times are Unix milliseconds.
//
// Optional members are pointers, or strings with omitempty whose schema
// minimum length is at least 1, so "absent" and "present" never blur.

// Envelope opens every control and signaling message.
type Envelope struct {
	V    int    `json:"v"`
	Type string `json:"type"`
	ID   string `json:"id"`
}

// FrameEnvelope opens every postMessage between the dashboard and a frame.
type FrameEnvelope struct {
	V int    `json:"v"`
	T string `json:"t"`
}

// ---- shared shapes ----

// Ref names a resource, or the machine itself for *.create.
type Ref struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
}

// ICEServer is one STUN/TURN server. TURN credentials are minted by the
// CP for one connection (ADR-0001).
type ICEServer struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username,omitempty"`
	Credential string   `json:"credential,omitempty"`
}

// Anchor is one permit-signing key of a control session.
type Anchor struct {
	Kid string `json:"kid"`
	Pub string `json:"pub"`
}

// Principal is {iss, sub, ten}.
type Principal struct {
	Iss string `json:"iss"`
	Sub string `json:"sub"`
	Ten string `json:"ten"`
}

// OpError is ADR-0004 §7 Error as it may leave the engine: Detail never does.
// Listener is set for foreign_listener only (ADR-0004 §4.2).
type OpError struct {
	Code      string      `json:"code"`
	Message   string      `json:"message"`
	Retryable bool        `json:"retryable"`
	Listener  *OpListener `json:"listener,omitempty"`
}

// OpListener is the listener found on an app's port: a UID with its user
// name when one exists, or none (a connect succeeded with no listener row).
type OpListener struct {
	None bool
	UID  uint32
	User string
}

func (l OpListener) MarshalJSON() ([]byte, error) {
	if l.None {
		return []byte(`"none"`), nil
	}
	v := struct {
		UID  uint32 `json:"uid"`
		User string `json:"user,omitempty"`
	}{l.UID, l.User}
	return json.Marshal(v)
}

func (l *OpListener) UnmarshalJSON(b []byte) error {
	if string(b) == `"none"` {
		*l = OpListener{None: true}
		return nil
	}
	var v struct {
		UID  uint32 `json:"uid"`
		User string `json:"user"`
	}
	if err := json.Unmarshal(b, &v); err != nil {
		return err
	}
	*l = OpListener{UID: v.UID, User: v.User}
	return nil
}

// Upstream is an app's upstream as inventory shows it.
type Upstream struct {
	Kind   string `json:"kind"`
	Port   int    `json:"port"`
	Family string `json:"family"`
}

// InventoryItem is the ADR-0004 §9 allowlist. The schema admits a terminal
// item or an app item, never a mixture; the terminal-only and app-only
// members are therefore optional here.
type InventoryItem struct {
	Ref            Ref       `json:"ref"`
	Label          string    `json:"label"`
	Recovered      *bool     `json:"recovered,omitempty"`
	CreatedAt      int64     `json:"created_at"`
	UpdatedAt      int64     `json:"updated_at"`
	State          string    `json:"state,omitempty"`
	ExitCode       *int      `json:"exit_code,omitempty"`
	Attached       *int      `json:"attached,omitempty"`
	LastAttachedAt *int64    `json:"last_attached_at,omitempty"`
	Unavailable    *bool     `json:"unavailable,omitempty"`
	Upstream       *Upstream `json:"upstream,omitempty"`
	Published      *bool     `json:"published,omitempty"`
	Reachability   string    `json:"reachability,omitempty"`
}

// Capability is one provider's capabilities in hello.
type Capability struct {
	Provider  string   `json:"provider"`
	Available bool     `json:"available"`
	Reason    string   `json:"reason,omitempty"`
	Version   string   `json:"version,omitempty"`
	Has       []string `json:"has"`
}

// Hints are the engine's self-description at enrollment start, display only.
type Hints struct {
	Hostname      string `json:"hostname,omitempty"`
	OS            string `json:"os,omitempty"`
	EngineVersion string `json:"engine_version,omitempty"`
}

// ---- control channel (engine <-> CP) ----

type AuthChallenge struct {
	Envelope
	Challenge string `json:"challenge"`
}

type AuthResponse struct {
	Envelope
	MachineID       string `json:"machine_id"`
	KeyVersion      uint32 `json:"key_version"`
	ContinuityToken string `json:"continuity_token,omitempty"`
	EngineTime      int64  `json:"engine_time"`
	Sig             string `json:"sig"`
}

type AuthOK struct {
	Envelope
	ContinuityNext string   `json:"continuity_next"`
	PermitAnchors  []Anchor `json:"permit_anchors"`
}

type Hello struct {
	Envelope
	EngineVersion string       `json:"engine_version"`
	Proto         []int        `json:"proto"`
	MachineID     string       `json:"machine_id"`
	StateID       string       `json:"state_id"`
	InventorySeq  uint64       `json:"inventory_seq"`
	Degraded      string       `json:"degraded,omitempty"`
	Capabilities  []Capability `json:"capabilities"`
}

type HelloAck struct {
	Envelope
	Proto        int    `json:"proto"`
	ServerTime   int64  `json:"server_time"`
	PolicyEpoch  uint64 `json:"policy_epoch"`
	OriginSuffix string `json:"origin_suffix"`
	OriginPort   int    `json:"origin_port,omitempty"` // 0: absent (443)
}

// EngineNotice reports something the owner should see; Value's unit is
// given by Code (cp_clock_regression: milliseconds).
type EngineNotice struct {
	Envelope
	Code  string `json:"code"`
	Value uint64 `json:"value"`
}

type ContinuityAck struct {
	Envelope
}

type Heartbeat struct {
	Envelope
	TS int64 `json:"ts"`
}

type InventorySnapshot struct {
	Envelope
	StateID   string          `json:"state_id"`
	Seq       uint64          `json:"seq"`
	Resources []InventoryItem `json:"resources"`
	// From v2 (VersionSharing): the engine's shares, and who is attached
	// to each terminal (ADR-0010 §6.2, §7.3). Absent means none.
	Grants     []ShareItem  `json:"grants,omitempty"`
	AttachedBy []Attachment `json:"attached_by,omitempty"`
}

// ShareItem is one engine-held share in inventory.snapshot (v2).
type ShareItem struct {
	ID       string       `json:"id"`
	Resource string       `json:"resource"`
	Grantee  ShareGrantee `json:"grantee"`
	Role     string       `json:"role"`
	NotAfter int64        `json:"not_after"`
	// Held is HeldListenerChanged while the app's port is served by a
	// program other than the one pinned for guests (v4 only, an app grant
	// only); empty when the grant is not held.
	Held string `json:"held,omitempty"`
}

// ShareGrantee is a share's grantee: a Lem user, by user ID.
type ShareGrantee struct {
	Kind string `json:"kind"`
	Sub  string `json:"sub"`
}

// Attachment is one live attachment to a terminal in inventory.snapshot
// (v2): who (a user ID, the owner included) and how (control or view);
// from v4 also one connection using an app, mode ModeUse.
type Attachment struct {
	Resource string `json:"resource"`
	Sub      string `json:"sub"`
	Mode     string `json:"mode"`
}

type InventoryAck struct {
	Envelope
	Seq uint64 `json:"seq"`
}

// OperationRequestMsg carries the operation document's exact bytes
// (base64url) and its permit. Decode the bytes only through
// protocol.PermitVerifier.ForOperationRequest.
type OperationRequestMsg struct {
	Envelope
	Request string `json:"request"`
	Permit  string `json:"permit"`
}

// OperationResult is the engine's result. RequestID echoes the
// operation.request envelope id; Key is absent when the request was
// refused before its key was known; Reason is the §8.3 audit code, which
// the CP never relays.
type OperationResult struct {
	Envelope
	RequestID string   `json:"request_id"`
	Key       string   `json:"key,omitempty"`
	OpID      string   `json:"op_id,omitempty"`
	State     string   `json:"state"`
	Target    *Ref     `json:"target,omitempty"`
	Error     *OpError `json:"error,omitempty"`
	Reason    string   `json:"reason,omitempty"`
	// Sealed is a succeeded app.discover's answer, sealed to the request's
	// reply_key (protocol.SealDiscovery): from VersionDiscovery only.
	Sealed string `json:"sealed,omitempty"`
}

type PolicyRevoke struct {
	Envelope
	Epoch     uint64   `json:"epoch"`
	PermitIDs []string `json:"permit_ids"`
	Grants    []string `json:"grants,omitempty"` // v2: shares to delete
}

type LeaseExtend struct {
	Envelope
	CID string `json:"cid"`
}

type ConnectionRequest struct {
	Envelope
	CID        string      `json:"cid"`
	Permit     string      `json:"permit"`
	Transport  string      `json:"transport,omitempty"`
	ICEServers []ICEServer `json:"ice_servers"`
}

// ConnectionOffer is the host's offer; the same shape on both channels.
type ConnectionOffer struct {
	Envelope
	CID string `json:"cid"`
	SDP string `json:"sdp"`
	HP  string `json:"hp"`
}

// ConnectionAnswer is the browser's answer; the same shape on both channels.
type ConnectionAnswer struct {
	Envelope
	CID string `json:"cid"`
	SDP string `json:"sdp"`
}

// ConnectionICE is a trickled candidate; the same shape on both channels.
type ConnectionICE struct {
	Envelope
	CID       string `json:"cid"`
	Candidate string `json:"candidate"`
}

// EngineConnectionError is the host's refusal, with its audit reason.
type EngineConnectionError struct {
	Envelope
	CID    string `json:"cid"`
	Code   string `json:"code"`
	Reason string `json:"reason"`
}

// ConnectionEstablished is the same shape on both channels.
type ConnectionEstablished struct {
	Envelope
	CID string `json:"cid"`
}

// ConnectionClosed is the same shape on both channels.
type ConnectionClosed struct {
	Envelope
	CID    string `json:"cid"`
	Reason string `json:"reason"`
}

type Disconnect struct {
	Envelope
	Code   int    `json:"code"`
	Reason string `json:"reason"`
}

// ---- signaling channel (browser <-> CP) ----

type ConnectionOpen struct {
	Envelope
	CID string `json:"cid"`
}

// BrowserConnectionError is what the browser sees: no reason.
// ConnectionRestart is the CP's control message that restarts an
// established connection's ICE with fresh servers (v5, ADR-0017).
type ConnectionRestart struct {
	Envelope
	CID        string      `json:"cid"`
	ICEServers []ICEServer `json:"ice_servers"`
}

// BrowserConnectionRestart is the dashboard's signaling request for an ICE
// restart of a connection it opened (ADR-0017).
type BrowserConnectionRestart struct {
	Envelope
	CID string `json:"cid"`
}

// ConnectionRestarting is the CP's answer to an accepted restart: the
// browser's fresh ICE servers.
type ConnectionRestarting struct {
	Envelope
	CID        string      `json:"cid"`
	ICEServers []ICEServer `json:"ice_servers"`
}

// ConnectionDisconnected is the host's word that an established
// connection's ICE went disconnected; the same shape on both channels (v5
// on the control channel).
type ConnectionDisconnected struct {
	Envelope
	CID string `json:"cid"`
}

type BrowserConnectionError struct {
	Envelope
	CID  string `json:"cid"`
	Code string `json:"code"`
}

type ConnectionClientError struct {
	Envelope
	CID  string `json:"cid"`
	Code string `json:"code"`
}

// BrowserOperationResult is the engine's result as relayed to the session.
type BrowserOperationResult struct {
	Envelope
	MachineID string   `json:"machine_id"`
	Key       string   `json:"key"`
	OpID      string   `json:"op_id,omitempty"`
	State     string   `json:"state"`
	Target    *Ref     `json:"target,omitempty"`
	Error     *OpError `json:"error,omitempty"`
	// Sealed is relayed as the engine sent it, on an app.discover's
	// result only: the CP cannot read it.
	Sealed string `json:"sealed,omitempty"`
}

// ---- HTTP bodies ----

type EnrollmentStartRequest struct {
	DevicePub string `json:"device_pub"`
	Hints     Hints  `json:"hints"`
}

type EnrollmentStartResponse struct {
	EnrollmentID    string `json:"enrollment_id"`
	DeviceCode      string `json:"device_code"`
	UserCode        string `json:"user_code"`
	VerificationURI string `json:"verification_uri"`
	EnrollChallenge string `json:"enroll_challenge"`
	ExpiresIn       int    `json:"expires_in"`
	Interval        int    `json:"interval"`
}

type EnrollmentExchangeRequest struct {
	DeviceCode string `json:"device_code"`
}

type Approver struct {
	Name          string `json:"name"`
	Email         string `json:"email,omitempty"` // absent when the provider sent none
	EmailVerified bool   `json:"email_verified"`
	Issuer        string `json:"issuer"`
}

type Tenant struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type EnrollmentExchangeResponse struct {
	EnrollmentID      string   `json:"enrollment_id"`
	Approver          Approver `json:"approver"`
	Tenant            Tenant   `json:"tenant"`
	OwnerUserID       string   `json:"owner_user_id"`
	ReplacesMachineID string   `json:"replaces_machine_id,omitempty"`
}

type EnrollmentConfirmRequest struct {
	DeviceCode string `json:"device_code"`
	Decision   string `json:"decision"`
	Sig        string `json:"sig"`
}

type EnrollmentConfirmResponse struct {
	MachineID       string    `json:"machine_id"`
	KeyVersion      uint32    `json:"key_version"`
	Owner           Principal `json:"owner"`
	ContinuityToken string    `json:"continuity_token"`
	PermitAnchors   []Anchor  `json:"permit_anchors"`
}

type EnrollmentLookupRequest struct {
	UserCode string `json:"user_code"`
}

type EnrollmentLookupResponse struct {
	EnrollmentID   string `json:"enrollment_id"`
	Hints          Hints  `json:"hints"`
	KeyFingerprint string `json:"key_fingerprint"`
	StartNetwork   string `json:"start_network"`
	ExpiresAt      int64  `json:"expires_at"`
}

type EnrollmentApproveRequest struct {
	UserCode          string `json:"user_code"`
	EnrollmentID      string `json:"enrollment_id"`
	TenantID          string `json:"tenant_id"`
	Alias             string `json:"alias,omitempty"`               // a new machine only
	ReplacesMachineID string `json:"replaces_machine_id,omitempty"` // a replacement only
}

// ConnectionCreateRequest is POST /v1/connections. UserID is the user the
// page was built for (refused unless the session's: 403 user_mismatch).
type ConnectionCreateRequest struct {
	UserID    string `json:"user_id"`
	MachineID string `json:"machine_id"`
	Resource  string `json:"resource"`
	FPB       string `json:"fp_b"`
	Transport string `json:"transport"`
	// ShareID names the share a guest connects under (ADR-0010 §6.4):
	// present exactly for another user's terminal shared with the user.
	ShareID string `json:"share_id,omitempty"`
	// Replaces is the cid of an attempt this page gave up before it
	// connected: the CP forgets it before counting, only if it is the
	// caller's own and never established (schema.json).
	Replaces string `json:"replaces,omitempty"`
}

type HostKey struct {
	Pub        string `json:"pub"`
	KeyVersion uint32 `json:"key_version"`
}

type ConnectionCreateResponse struct {
	CID        string      `json:"cid"`
	Permit     string      `json:"permit"`
	HostKey    HostKey     `json:"host_key"`
	ICEServers []ICEServer `json:"ice_servers"`
	// Relay says why ice_servers has no relay: "exhausted" (the user's
	// allowance is used up) or "unavailable" (the meter fails closed).
	Relay string `json:"relay,omitempty"`
	// Mode is a guest connection's stream mode, "view" (Can view) or
	// "control" (Can type); absent on the owner's.
	Mode string `json:"mode,omitempty"`
}

// ---- sharing (ADR-0010) ----

// ShareView is one share as its owner or its grantee sees it (the
// schema's share_item). Names and emails are as the CP knows them.
type ShareView struct {
	ID            string `json:"id"`
	MachineID     string `json:"machine_id"`
	MachineAlias  string `json:"machine_alias,omitempty"`
	Resource      string `json:"resource"` // a terminal's or an app's ID
	ResourceLabel string `json:"resource_label,omitempty"`
	// Upstream is an app share's port and family while the app is in the
	// machine's inventory, to the owner, and to the grantee only while the
	// share is active: the guest's frame init.
	Upstream        *FrameUpstream `json:"upstream,omitempty"`
	Role            string         `json:"role"`
	State           string         `json:"state"`
	Lifetime        int64          `json:"lifetime"` // seconds
	CreatedAt       int64          `json:"created_at"`
	InviteExpiresAt int64          `json:"invite_expires_at"`
	// Email is the address an invitation is bound to: the owner's view only.
	Email string `json:"email,omitempty"`
	// Addressed: the invitation's acceptance will give access with no
	// confirm (ADR-0010 §18): bound to an address, under a session the
	// control plane kept. Either side.
	Addressed bool `json:"addressed,omitempty"`
	// JoinedNotice: the owner's notice that this active share was given on
	// its acceptance, until dismissed. The owner's view only.
	JoinedNotice    bool   `json:"joined_notice,omitempty"`
	OwnerID         string `json:"owner_id"`
	OwnerName       string `json:"owner_name"`
	OwnerEmail      string `json:"owner_email,omitempty"`
	OwnerProvider   string `json:"owner_provider"`
	GranteeID       string `json:"grantee_id,omitempty"`
	GranteeName     string `json:"grantee_name,omitempty"`
	GranteeEmail    string `json:"grantee_email,omitempty"`
	GranteeProvider string `json:"grantee_provider,omitempty"`
	GranteeSince    *int64 `json:"grantee_since,omitempty"`
	NotAfter        *int64 `json:"not_after,omitempty"`
	// Held is HeldListenerChanged on an active app share while its engine
	// reports the grant held; to both parties.
	Held      string `json:"held,omitempty"`
	EndedAt   *int64 `json:"ended_at,omitempty"`
	EndReason string `json:"end_reason,omitempty"`
}

// ShareCreateRequest is POST /v1/shares: the owner invites someone to a
// terminal or an app, by verified email or (Email empty) by link only.
// Resource and Role pair by kind (the schema's variants): a terminal with
// terminal.viewer or terminal.typist, an app with app.user.
type ShareCreateRequest struct {
	MachineID string `json:"machine_id"`
	Resource  string `json:"resource"`
	Role      string `json:"role"`
	Lifetime  int64  `json:"lifetime,omitempty"` // seconds; 0: the role's default
	Email     string `json:"email,omitempty"`
}

// ShareCreateResponse is POST /v1/shares's 201: the invitation and its
// link token, shown this once.
type ShareCreateResponse struct {
	Share ShareView `json:"share"`
	Token string    `json:"token"`
}

// ShareResponse is one share after a call that read or changed it.
type ShareResponse struct {
	Share ShareView `json:"share"`
}

// ShareListResponse is GET /v1/shares: the owner's sharing list.
type ShareListResponse struct {
	Shares []ShareView `json:"shares"`
}

// SharedListResponse is GET /v1/shared: Shared with me. InvitationsTotal
// is how many invitations are addressed to the user's email, of which
// Shares holds at most 20 (and at most 3 of any one owner).
type SharedListResponse struct {
	Shares           []ShareView `json:"shares"`
	InvitationsTotal int64       `json:"invitations_total"`
}

// ShareConfirmRequest is POST /v1/shares/{id}/confirm: what the owner's
// screen showed, which the share must still be (ADR-0010 §5.2): the
// account that accepted, the role and the lifetime in seconds.
type ShareConfirmRequest struct {
	GranteeID string `json:"grantee_id"`
	Role      string `json:"role"`
	Lifetime  int64  `json:"lifetime"`
}

// ShareRevokeRequest is the empty body of POST /v1/shares/{id}/revoke.
type ShareRevokeRequest struct{}

// ShareLeaveRequest is the empty body of POST /v1/shares/{id}/leave.
type ShareLeaveRequest struct{}

// ShareDismissRequest is the empty body of POST /v1/shares/{id}/dismiss.
type ShareDismissRequest struct{}

// ShareRepinRequest is the empty body of POST /v1/shares/{id}/repin: the
// owner's Continue sharing for a held app share (ADR-0013 §5.2).
type ShareRepinRequest struct{}

// InvitationRequest names an invitation by its link token or by its ID
// (exactly one): POST /v1/invitations/lookup, accept, decline.
type InvitationRequest struct {
	Token   string `json:"token,omitempty"`
	ShareID string `json:"share_id,omitempty"`
}

// PresenceItem is one attachment to a terminal (mode control or view) or
// one connection using an app (mode ModeUse): who, and how. UserID and
// Name are absent for an attachment the CP cannot name: a user who is
// neither the owner nor the grantee of an active share of that resource.
type PresenceItem struct {
	Resource string `json:"resource"`
	UserID   string `json:"user_id,omitempty"`
	Mode     string `json:"mode"`
	Name     string `json:"name,omitempty"`
}

// PresenceResponse is who is attached to a machine's terminals now.
type PresenceResponse struct {
	Online     bool           `json:"online"`
	AttachedBy []PresenceItem `json:"attached_by"`
	// Shares is, on GET /__lem/tab/presence for the owner's own tab only,
	// the active shares of the tab's one resource (ADR-0014 §7.3); absent
	// on every other answer, a guest's tab's included.
	Shares []TabShare `json:"shares,omitempty"`
}

// TabShare is one active share of the owner's tab's resource: what the
// owner's Stop sharing names (POST /__lem/tab/shares/{share_id}/revoke),
// and grantee_id, which presence entries' user_id ties to it.
type TabShare struct {
	ID          string `json:"id"`
	GranteeID   string `json:"grantee_id"`
	GranteeName string `json:"grantee_name,omitempty"`
	Role        string `json:"role"`
	State       string `json:"state"`
}

// ReportCreateRequest is POST /v1/reports: a party to a share reports it.
// Token is an invitation's link token, as InvitationRequest's: the
// standing of someone who opened a link invitation and has not accepted
// or declined it.
type ReportCreateRequest struct {
	ShareID string `json:"share_id"`
	Reason  string `json:"reason"`
	Text    string `json:"text,omitempty"`
	Token   string `json:"token,omitempty"`
}

// ReportCreateResponse is POST /v1/reports's 201: the stored report's ID.
type ReportCreateResponse struct {
	ID string `json:"id"`
}

// ---- own tabs (ADR-0014) ----

// TabCreateRequest is POST /v1/tabs: the dashboard mints a code for one
// resource's own tab. Binding is the open's b, OpenID its i.
type TabCreateRequest struct {
	UserID    string `json:"user_id"`
	MachineID string `json:"machine_id"`
	Resource  string `json:"resource"`
	ShareID   string `json:"share_id,omitempty"`
	Copy      string `json:"copy,omitempty"`
	Binding   string `json:"binding"`
	OpenID    string `json:"open_id"`
}

// TabCreateResponse is POST /v1/tabs's 201: the landing URL the CP built.
type TabCreateResponse struct {
	URL string `json:"url"`
}

// TabCopyRequest is POST /v1/tabs/copy: the owner lowered program copy
// for a machine; it never raises a tab's mode.
type TabCopyRequest struct {
	MachineID string `json:"machine_id"`
	Copy      string `json:"copy"`
}

// TabResolveResponse is GET /v1/tabs/resolve/{label}: the resource a t
// label names for the signed-in user.
type TabResolveResponse struct {
	MachineID string `json:"machine_id"`
	Resource  string `json:"resource"`
	ShareID   string `json:"share_id,omitempty"`
}

// TabNonceRequest is the empty body of POST /__lem/tab/nonce.
type TabNonceRequest struct{}

// TabNonceResponse is a nonce for one signed request at the host.
type TabNonceResponse struct {
	Nonce string `json:"nonce"`
}

// TabJWK is the tab key's public JWK. D must be absent; the schema lets
// it through so that the exchange refuses it and spends the code.
type TabJWK struct {
	Kty    string   `json:"kty"`
	Crv    string   `json:"crv"`
	X      string   `json:"x"`
	Y      string   `json:"y"`
	D      string   `json:"d,omitempty"`
	Ext    *bool    `json:"ext,omitempty"`
	KeyOps []string `json:"key_ops,omitempty"`
}

// TabSessionRequest is POST /__lem/tab/session: the exchange, or with
// Code alone the burn of a code this browser did not start.
type TabSessionRequest struct {
	Code string  `json:"code"`
	O    string  `json:"o,omitempty"`
	JWK  *TabJWK `json:"jwk,omitempty"`
	Sig  string  `json:"sig,omitempty"`
}

// TabTokenRequest is POST /__lem/tab/token.
type TabTokenRequest struct {
	Nonce string `json:"nonce"`
	JKT   string `json:"jkt"`
	Sig   string `json:"sig"`
}

// The states of tab.token.response: TabLive with a token, or why the tab
// session ended, or TabRekeyed for a key it held before.
const (
	TabLive       = "live"
	TabSignedOut  = "signed_out"
	TabExpired    = "expired"
	TabShareEnded = "share_ended"
	TabGone       = "gone"
	TabReplaced   = "replaced"
	TabRekeyed    = "rekeyed"
)

// TabTokenResponse is a read token (State TabLive), or why there is none.
type TabTokenResponse struct {
	State     string `json:"state"`
	Token     string `json:"token,omitempty"`
	ExpiresIn int    `json:"expires_in,omitempty"`
}

// TabMeResponse is GET /__lem/tab/me: the frame's init and the bar.
type TabMeResponse struct {
	UserID        string         `json:"user_id"`
	OwnerID       string         `json:"owner_id"`
	MachineID     string         `json:"machine_id"`
	Resource      string         `json:"resource"`
	Kind          string         `json:"kind"`
	Upstream      *FrameUpstream `json:"upstream,omitempty"`
	EngineVersion string         `json:"engine_version,omitempty"`
	ResourceLabel string         `json:"resource_label,omitempty"`
	MachineAlias  string         `json:"machine_alias,omitempty"`
	AccountName   string         `json:"account_name"`
	ShareID       string         `json:"share_id,omitempty"`
	Role          string         `json:"role,omitempty"`
	OwnerName     string         `json:"owner_name,omitempty"`
	Held          string         `json:"held,omitempty"`
	Copy          string         `json:"copy"`
}

// TabConnectionCreateRequest is POST /__lem/tab/connections: the rest of
// connection.create comes from the tab session.
type TabConnectionCreateRequest struct {
	FPB       string `json:"fp_b"`
	Transport string `json:"transport"`
	// Replaces is ConnectionCreateRequest's, signed after transport.
	Replaces string `json:"replaces,omitempty"`
	Nonce    string `json:"nonce"`
	JKT      string `json:"jkt"`
	Sig      string `json:"sig"`
}

// TabRevokeRequest is POST /__lem/tab/shares/{share_id}/revoke.
type TabRevokeRequest struct {
	Nonce string `json:"nonce"`
	JKT   string `json:"jkt"`
	Sig   string `json:"sig"`
}

// TabChallenge is the CP's first frame on a tab's signaling socket.
type TabChallenge struct {
	Envelope
	Nonce string `json:"nonce"`
}

// TabAuth is the shell's answer to TabChallenge.
type TabAuth struct {
	Envelope
	JKT string `json:"jkt"`
	Sig string `json:"sig"`
}

// TabCopy lowers an open tab's program-copy mode.
type TabCopy struct {
	Envelope
	Copy string `json:"copy"`
}

// RelayUsageResponse is a user's relay this month, per pool (ADR-0015 §8.4):
// Own for their own machines, Shared for what is shared with them; a pool
// whose allowance is unlimited is absent.
type RelayUsageResponse struct {
	Own      *RelayPoolUsage `json:"own,omitempty"`
	Shared   *RelayPoolUsage `json:"shared,omitempty"`
	ResetsAt int64           `json:"resets_at"`
}

// RelayPoolUsage is one pool's relayed bytes this month and its allowance.
type RelayPoolUsage struct {
	Used      int64 `json:"used"`
	Allowance int64 `json:"allowance"`
}

type OperationCreateRequest struct {
	MachineID string `json:"machine_id"`
	Request   string `json:"request"`
}

type OperationCreateResponse struct {
	Key string `json:"key"`
}

type MachineSummary struct {
	MachineID  string `json:"machine_id"`
	Alias      string `json:"alias"`
	Status     string `json:"status"`
	Online     bool   `json:"online"`
	KeyVersion uint32 `json:"key_version"`
	LastSeen   *int64 `json:"last_seen,omitempty"`
	// EngineVersion is the engine_version of the machine's last hello:
	// display text, absent before one.
	EngineVersion string `json:"engine_version,omitempty"`
}

// MeUser is the signed-in user as GET /v1/me shows it.
type MeUser struct {
	ID     string `json:"id"`
	Issuer string `json:"issuer"`
	Email  string `json:"email,omitempty"`
	Name   string `json:"name"`
}

// MeResponse is GET /v1/me: the dashboard's view of who is signed in.
type MeResponse struct {
	User        MeUser `json:"user"`
	Tenant      Tenant `json:"tenant"`
	StepUpFresh bool   `json:"step_up_fresh"`
	CPOrigin    string `json:"cp_origin"`
	SessionID   string `json:"session_id,omitempty"`
	// Notices are the machines added or re-keyed in the last 14 days and
	// after the user last acknowledged them (ADR-0007 §3.4), newest first.
	Notices []MachineNotice `json:"notices,omitempty"`
	// NoticesMore says there were more than the notices returned (the
	// newest); the banner shows a count with a plus.
	NoticesMore bool `json:"notices_more,omitempty"`
	// LatestEngineVersion is the release this control plane was built as
	// (vX.Y.Z), whose engine is therefore released: the dashboard compares
	// machines' engine versions with it. Absent for any other build.
	LatestEngineVersion string `json:"latest_engine_version,omitempty"`
	// Sharing is true when sharing between users is on (ADR-0010):
	// the sharing routes exist. Absent when it is off.
	Sharing bool `json:"sharing,omitempty"`
	// AppSharing is true when apps can be shared too (ADR-0013 §7.1):
	// sharing is on and the deployment's resource frames are cross-site
	// with its dashboard. Absent otherwise; never without Sharing.
	AppSharing bool `json:"app_sharing,omitempty"`
	// OwnTab is true when resources can be opened in their own tab
	// (ADR-0014 §11). Absent otherwise.
	OwnTab bool `json:"own_tab,omitempty"`
	// Panes is always true: the dashboard writes version-2 workspace
	// documents (ADR-0015). Kept for a dashboard loaded before LEM_PANES
	// was retired, which would otherwise keep version 1.
	Panes bool `json:"panes,omitempty"`
}

// NoticeAckRequest is POST /v1/notices/ack: the user acknowledges the
// machine notices through the newest one they were shown, by its seq.
type NoticeAckRequest struct {
	Seq uint64 `json:"seq"`
}

// WorkspaceTab is one tab of the user's workspace: its own ID (made by
// the dashboard, so one app can have two tabs) and the resource it shows.
// MachineID and Ref are checked for format only: a connection is
// authorised when it is asked for, so naming another user's resource here
// gains nothing.
type WorkspaceTab struct {
	ID        string `json:"id"`
	MachineID string `json:"machine_id"`
	Kind      string `json:"kind"`
	Ref       string `json:"ref"`
}

// WorkspaceState is the user's workspace document, the same on every
// device, in version V. Version 1: its tabs in order, the layout, the tab in
// each pane ("" for none) and the pane tabs open in. Version 2 (ADR-0015
// §4.2) is V2 alone, and the version-1 fields are then unset. No names: the
// dashboard takes them from the inventory.
type WorkspaceState struct {
	V      int            `json:"v"`
	Tabs   []WorkspaceTab `json:"tabs"`
	Layout string         `json:"layout"`
	Panes  []string       `json:"panes"`
	Focus  int            `json:"focus"`
	// V2 is the version-2 document, set exactly when V is 2. Its panes
	// member shares version 1's name, so the two are encoded apart
	// (MarshalJSON).
	V2 *WorkspaceStateV2 `json:"-"`
}

// WorkspaceStateV2 is version 2 of the workspace document (ADR-0015 §4.2):
// the user's workspaces in order, every pane (one resource view, a
// version-1 tab's successor) and each workspace's split tree as flat cells,
// grouped by workspace and in pre-order, which keeps the document four
// levels deep. The CP's checks beyond the schema are ADR-0015 §4.3's.
type WorkspaceStateV2 struct {
	Workspaces []WorkspaceItem `json:"workspaces"`
	Panes      []WorkspacePane `json:"panes"`
	Cells      []WorkspaceCell `json:"cells"`
}

// WorkspaceItem is one workspace of version 2: its own ID and its name,
// at most 32 bytes ("" for none: the dashboard labels it by its panes).
type WorkspaceItem struct {
	ID   string `json:"id"`
	Name string `json:"name,omitempty"`
}

// WorkspacePane is one pane of version 2: its own ID, the resource it
// shows and, for another user's resource, the share it is reached through.
// None of it grants anything: a connection is authorised when it is asked
// for, the share's machine and resource included.
type WorkspacePane struct {
	ID        string `json:"id"`
	MachineID string `json:"machine_id"`
	Kind      string `json:"kind"`
	Ref       string `json:"ref"`
	ShareID   string `json:"share_id,omitempty"`
}

// WorkspaceCell is one node of a workspace's tree: a split (Split set), a
// leaf showing a pane (Pane set) or the empty pane (neither). Parent is the
// position of its parent among its workspace's cells, nil for the root;
// Weight its share of the parent in ten-thousandths.
type WorkspaceCell struct {
	Workspace int    `json:"workspace"`
	Parent    *int   `json:"parent,omitempty"`
	Weight    int    `json:"weight"`
	Split     string `json:"split,omitempty"`
	Pane      string `json:"pane,omitempty"`
}

// workspaceV1 is WorkspaceState's version-1 encoding: its own members, no
// methods.
type workspaceV1 WorkspaceState

// workspaceV2 is the version-2 encoding: v, then the document's members.
type workspaceV2 struct {
	V int `json:"v"`
	WorkspaceStateV2
}

// MarshalJSON writes the version V names: version 2 from V2 alone (an
// empty pane list as [], never null), any other from the version-1 fields.
// Encode then checks the result against the contract as for every message.
func (s WorkspaceState) MarshalJSON() ([]byte, error) {
	if s.V != 2 {
		return json.Marshal(workspaceV1(s))
	}
	if s.V2 == nil {
		return nil, errors.New("wire: workspace_state version 2 without its document")
	}
	d := *s.V2
	if d.Panes == nil {
		d.Panes = []WorkspacePane{}
	}
	return json.Marshal(workspaceV2{V: 2, WorkspaceStateV2: d})
}

// UnmarshalJSON reads either version, by v. It is reached only through
// Decode (after the contract's check) and the CP's own stored documents,
// which it wrote after that check.
func (s *WorkspaceState) UnmarshalJSON(b []byte) error {
	var head struct {
		V int `json:"v"`
	}
	if err := json.Unmarshal(b, &head); err != nil {
		return err
	}
	if head.V != 2 {
		var v1 workspaceV1
		if err := json.Unmarshal(b, &v1); err != nil {
			return err
		}
		*s = WorkspaceState(v1)
		return nil
	}
	var v2 workspaceV2
	if err := json.Unmarshal(b, &v2); err != nil {
		return err
	}
	*s = WorkspaceState{V: 2, V2: &v2.WorkspaceStateV2}
	return nil
}

// WorkspaceResponse is GET /v1/workspace: the session's user, and the
// stored revision and state (revision 0 and an empty state when there is
// none).
type WorkspaceResponse struct {
	UserID   string         `json:"user_id"`
	Revision uint64         `json:"revision"`
	State    WorkspaceState `json:"state"`
}

// WorkspacePutRequest is PUT /v1/workspace: the user the dashboard writes
// for (refused unless the session's), the whole state, and the revision the
// dashboard last read or wrote.
type WorkspacePutRequest struct {
	UserID   string         `json:"user_id"`
	Revision uint64         `json:"revision"`
	State    WorkspaceState `json:"state"`
}

// WorkspacePutResponse is PUT /v1/workspace's 200: the stored revision.
type WorkspacePutResponse struct {
	Revision uint64 `json:"revision"`
}

// WorkspaceConflict is PUT /v1/workspace's 409: the conflict problem with
// the stored revision and state as extension members (RFC 9457).
type WorkspaceConflict struct {
	Type     string         `json:"type"`
	Title    string         `json:"title"`
	Status   int            `json:"status"`
	Code     string         `json:"code"`
	UserID   string         `json:"user_id"`
	Revision uint64         `json:"revision"`
	State    WorkspaceState `json:"state"`
}

// MachineNotice is one banner line: machine X approved (added) or
// re-keyed at, from the approving browser's network.
type MachineNotice struct {
	// Seq orders confirmations exactly (two in one second are two seqs);
	// the acknowledgement names the newest one shown.
	Seq       uint64 `json:"seq"`
	Kind      string `json:"kind"`
	MachineID string `json:"machine_id"`
	// Alias is the machine's alias at the confirmation; CurrentAlias its
	// alias now, set only when it was renamed since.
	Alias        string `json:"alias"`
	CurrentAlias string `json:"current_alias,omitempty"`
	At           int64  `json:"at"`
	Network      string `json:"network,omitempty"`
}

// SessionListResponse is GET /v1/sessions: the user's live sign-ins
// (ADR-0007 §3.4).
type SessionListResponse struct {
	Provider string        `json:"provider"`
	Sessions []SessionInfo `json:"sessions"`
	// MachineChanges are the machines added or re-keyed in the last 90
	// days, acknowledged or not, newest first: the banner's history.
	MachineChanges     []MachineNotice `json:"machine_changes,omitempty"`
	MachineChangesMore bool            `json:"machine_changes_more,omitempty"`
}

// SessionInfo is one live session, by its sd_ discriminator, never its sid.
type SessionInfo struct {
	SessionID  string `json:"session_id"`
	SignedInAt int64  `json:"signed_in_at"`
	Network    string `json:"network,omitempty"`
	Agent      string `json:"agent,omitempty"`
	Current    bool   `json:"current"`
}

// LogoutAllRequest is the empty body of POST /auth/logout-all.
type LogoutAllRequest struct{}

type MachineListResponse struct {
	Machines []MachineSummary `json:"machines"`
}

type ResourceListResponse struct {
	MachineID string          `json:"machine_id"`
	StateID   string          `json:"state_id"`
	Seq       uint64          `json:"seq"`
	Resources []InventoryItem `json:"resources"`
	Unknown   []Ref           `json:"unknown"`
}

// MachineRevokeRequest is the empty body of POST /v1/machines/{id}/revoke.
type MachineRevokeRequest struct{}

// MachineRenameRequest is POST /v1/machines/{id}/rename: the new alias.
type MachineRenameRequest struct {
	Alias string `json:"alias"`
}

// LogoutRequest is the empty body of POST /auth/logout.
type LogoutRequest struct{}

// Problem is the RFC 9457 error body. Use NewProblem: it fixes title and
// status by code, so two refusals with the same code are byte-identical.
type Problem struct {
	Type   string `json:"type"`
	Title  string `json:"title"`
	Status int    `json:"status"`
	Code   string `json:"code"`
	// Contact is the deployment's abuse mailbox, on a report a limit
	// turned away only (POST /v1/reports, rate_limited).
	Contact string `json:"contact,omitempty"`
	// Limit names which limit a limit_reached refusal hit (the
	// entitlements' key, or guest_connections_per_person); absent on
	// every other problem.
	Limit string `json:"limit,omitempty"`
	// Scope is ScopeNetwork on a rate_limited refusal of a t host's API
	// whose limit is the client's wider network's, shared with others;
	// absent on every other problem.
	Scope string `json:"scope,omitempty"`
}

// ScopeNetwork is Problem.Scope's one value.
const ScopeNetwork = "network"

// ---- frame postMessage (dashboard <-> resource frame) ----

type FrameUpstream struct {
	Port   int    `json:"port"`
	Family string `json:"family"`
}

type FrameInit struct {
	FrameEnvelope
	Kind       string         `json:"kind"`
	UserID     string         `json:"user_id"`
	MachineID  string         `json:"machine_id"`
	ResourceID string         `json:"resource_id"`
	Upstream   *FrameUpstream `json:"upstream,omitempty"`
	Scroll     *bool          `json:"scroll,omitempty"`
	Copy       *bool          `json:"copy,omitempty"`
	CopyOff    *bool          `json:"copy_off,omitempty"`
	// Path is an app's first path and query in its own tab (ADR-0014
	// §3.2); "" is /.
	Path string `json:"path,omitempty"`
}

// FrameCopy is D's decision on program copy (OSC 52) for the machine.
type FrameCopy struct {
	FrameEnvelope
	Allow bool  `json:"allow"`
	Off   *bool `json:"off,omitempty"`
	// Paused: an own tab's Program copy switch is off (ADR-0014 §9);
	// Allow and Off are the mode underneath.
	Paused *bool `json:"paused,omitempty"`
}

// FrameKeys is a terminal frame's word that its window took the keys or
// lost them (ADR-0015 §6.6).
type FrameKeys struct {
	FrameEnvelope
	Has bool `json:"has"`
}

// FrameFocusOut is a terminal frame's word that the user pressed the
// pane-mode chord there (ADR-0015 §6.4, §6.7). It carries nothing; D takes
// it only from a terminal frame holding the keys by D's give.
type FrameFocusOut struct{ FrameEnvelope }

// FrameCopySupported is a terminal frame's word that the engine carries
// program copies (its SYN reply said so).
type FrameCopySupported struct{ FrameEnvelope }

// FrameViewSize is a view frame's word of the size it draws the owner's
// window at (ADR-0010 §16 item 19): display only.
type FrameViewSize struct {
	FrameEnvelope
	CID  string `json:"cid"`
	Cols int    `json:"cols"`
	Rows int    `json:"rows"`
}

// FrameStreamEnd is a view frame's word that its terminal stream ended:
// "refused" before the engine's SYN reply, "ended" after.
type FrameStreamEnd struct {
	FrameEnvelope
	CID    string `json:"cid"`
	Reason string `json:"reason"`
}

// FrameContent is an app frame's word of whether its content frame has shown
// a document yet: "loading", "loaded" or "failed". Display only, and nothing
// of the app's.
type FrameContent struct {
	FrameEnvelope
	S string `json:"s"`
}

// FrameTitle is a terminal frame's word of the title its program set (OSC 0
// or 2), cleaned to the text format and at most 120 bytes: display only
// (ADR-0015 §10). Empty: no title.
type FrameTitle struct {
	FrameEnvelope
	S string `json:"s"`
}

// FrameBell is a terminal frame's word that its program rang the bell:
// display only (ADR-0015 §10).
type FrameBell struct{ FrameEnvelope }

// FrameStatus is a terminal frame's word of its program's state (OSC 7501's
// root record, docs/protocol/terminal-status.md): "none", "idle",
// "working", "blocked", "done" or "error". Display only (ADR-0015 §10).
type FrameStatus struct {
	FrameEnvelope
	S string `json:"s"`
}

// FrameCopyAsk is a terminal frame's request that D ask the user.
type FrameCopyAsk struct{ FrameEnvelope }

type FramePrepare struct{ FrameEnvelope }

type FrameOffer struct {
	FrameEnvelope
	CID        string      `json:"cid"`
	SDP        string      `json:"sdp"`
	ICEServers []ICEServer `json:"ice_servers"`
	Transport  string      `json:"transport"`
	Mode       string      `json:"mode,omitempty"`
}

// FrameRestart is D's ICE restart of the frame's open connection
// (ADR-0017): the host's new offer, with the fresh servers.
type FrameRestart struct {
	FrameEnvelope
	CID        string      `json:"cid"`
	SDP        string      `json:"sdp"`
	ICEServers []ICEServer `json:"ice_servers"`
}

type FrameICE struct {
	FrameEnvelope
	CID       string `json:"cid"`
	Candidate string `json:"candidate"`
}

type FrameClose struct {
	FrameEnvelope
	CID    string `json:"cid"`
	Reason string `json:"reason"`
}

type FrameReady struct {
	FrameEnvelope
	Build string `json:"build"`
}

type FrameFP struct {
	FrameEnvelope
	FPB string `json:"fp_b"`
}

type FrameAnswer struct {
	FrameEnvelope
	CID string `json:"cid"`
	SDP string `json:"sdp"`
}

type FrameState struct {
	FrameEnvelope
	CID  string `json:"cid"`
	S    string `json:"s"`
	Path string `json:"path,omitempty"`
}

type FrameClear struct{ FrameEnvelope }

// FrameFocus is D giving the frame the keys (ADR-0015 §6).
type FrameFocus struct{ FrameEnvelope }

type FrameCleared struct{ FrameEnvelope }

type FrameClearFailed struct{ FrameEnvelope }

// ---- operation documents ----

// TerminalCreateArgs etc. are the args member per kind (ADR-0004 §9).
type TerminalCreateArgs struct {
	Label string `json:"label"`
	Cols  int    `json:"cols"`
	Rows  int    `json:"rows"`
	Cwd   string `json:"cwd,omitempty"`
}

type AppCreateArgs struct {
	Label       string       `json:"label"`
	Port        int          `json:"port"`
	Addr        string       `json:"addr,omitempty"`
	ListenerUID *ListenerUID `json:"listener_uid,omitempty"`
}

// EmptyArgs is the args of terminal.stop and app.delete.
type EmptyArgs struct{}

// RenameArgs is the args of terminal.rename and app.rename: the new name.
type RenameArgs struct {
	Label string `json:"label"`
}

// ListenerUID is a UID, or "none": no listener row may exist (ADR-0004 §4.2).
type ListenerUID struct {
	None bool
	UID  uint32
}

func (u ListenerUID) MarshalJSON() ([]byte, error) {
	if u.None {
		return []byte(`"none"`), nil
	}
	return []byte(strconv.FormatUint(uint64(u.UID), 10)), nil
}

func (u *ListenerUID) UnmarshalJSON(b []byte) error {
	if string(b) == `"none"` {
		*u = ListenerUID{None: true}
		return nil
	}
	n, err := strconv.ParseUint(string(b), 10, 32)
	if err != nil {
		return fmt.Errorf("listener_uid: %w", err)
	}
	*u = ListenerUID{UID: uint32(n)}
	return nil
}

type TerminalCreate struct {
	Key    string             `json:"key"`
	Kind   string             `json:"kind"`
	Target Ref                `json:"target"`
	Args   TerminalCreateArgs `json:"args"`
}

type TerminalStop struct {
	Key    string    `json:"key"`
	Kind   string    `json:"kind"`
	Target Ref       `json:"target"`
	Args   EmptyArgs `json:"args"`
}

type AppCreate struct {
	Key    string        `json:"key"`
	Kind   string        `json:"kind"`
	Target Ref           `json:"target"`
	Args   AppCreateArgs `json:"args"`
}

type AppDelete struct {
	Key    string    `json:"key"`
	Kind   string    `json:"kind"`
	Target Ref       `json:"target"`
	Args   EmptyArgs `json:"args"`
}

type TerminalRename struct {
	Key    string     `json:"key"`
	Kind   string     `json:"kind"`
	Target Ref        `json:"target"`
	Args   RenameArgs `json:"args"`
}

type AppRename struct {
	Key    string     `json:"key"`
	Kind   string     `json:"kind"`
	Target Ref        `json:"target"`
	Args   RenameArgs `json:"args"`
}

// AppDiscover is the app.discover operation document (ADR-0004 §4.4): the
// owner asks which loopback ports the machine could serve now.
type AppDiscover struct {
	Key    string          `json:"key"`
	Kind   string          `json:"kind"`
	Target Ref             `json:"target"`
	Args   AppDiscoverArgs `json:"args"`
}

// AppDiscoverArgs carries the key the answer is sealed to: an uncompressed
// P-256 public key, base64url, made by the dashboard for this request.
type AppDiscoverArgs struct {
	ReplyKey string `json:"reply_key"`
}

// ShareGrant is the share.grant operation document (ADR-0010 §6.2).
type ShareGrant struct {
	Key    string         `json:"key"`
	Kind   string         `json:"kind"`
	Target Ref            `json:"target"`
	Args   ShareGrantArgs `json:"args"`
}

// ShareGrantArgs are share.grant's args. NotAfter is Unix milliseconds,
// CP time.
type ShareGrantArgs struct {
	GrantID  string       `json:"grant_id"`
	Grantee  ShareGrantee `json:"grantee"`
	Role     string       `json:"role"`
	NotAfter int64        `json:"not_after"`
	Display  string       `json:"display,omitempty"`
	// Repin (v4, an app grant only) is the owner's Continue sharing: pin
	// the program that serves the app's port now for the guests of a share
	// the engine holds with these same values (ADR-0013 §5.2).
	Repin bool `json:"repin,omitempty"`
}

var _ json.Marshaler = ListenerUID{}
