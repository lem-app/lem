// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package wire

import (
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
)

// UnmarshalJSON returns ErrUseDecode because encoding/json matches members
// case-insensitively and accepts unknown ones; use Decode. Optional members are
// pointers or omitempty strings with a minimum length, so absent and present never blur.

type Envelope struct {
	V    int    `json:"v"`
	Type string `json:"type"`
	ID   string `json:"id"`
}

type FrameEnvelope struct {
	V int    `json:"v"`
	T string `json:"t"`
}

type Ref struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
}

type ICEServer struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username,omitempty"`
	Credential string   `json:"credential,omitempty"`
}

type Anchor struct {
	Kid string `json:"kid"`
	Pub string `json:"pub"`
}

type Principal struct {
	Iss string `json:"iss"`
	Sub string `json:"sub"`
	Ten string `json:"ten"`
}

// Detail never leaves the engine.
type OpError struct {
	Code      string      `json:"code"`
	Message   string      `json:"message"`
	Retryable bool        `json:"retryable"`
	Listener  *OpListener `json:"listener,omitempty"`
}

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

type Upstream struct {
	Kind   string `json:"kind"`
	Port   int    `json:"port"`
	Family string `json:"family"`
}

type InventoryItem struct {
	Ref   Ref    `json:"ref"`
	Label string `json:"label"`
	// Sealed by the machine; Label is then ConstantLabel.
	Name           string    `json:"name,omitempty"`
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

type Capability struct {
	Provider  string   `json:"provider"`
	Available bool     `json:"available"`
	Reason    string   `json:"reason,omitempty"`
	Version   string   `json:"version,omitempty"`
	Has       []string `json:"has"`
}

// What a machine being enrolled tells the control plane of itself. Its name is sealed in the
// link ceremony, never here.
type Platform struct {
	OS            string `json:"os,omitempty"`
	EngineVersion string `json:"engine_version,omitempty"`
}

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
	OriginPort   int    `json:"origin_port,omitempty"`
}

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
	StateID    string          `json:"state_id"`
	Seq        uint64          `json:"seq"`
	Resources  []InventoryItem `json:"resources"`
	Grants     []ShareItem     `json:"grants,omitempty"`
	AttachedBy []Attachment    `json:"attached_by,omitempty"`
	// From v14.
	TerminalsLack []string `json:"terminals_lack,omitempty"`
	// From v17.
	AccessRev     string             `json:"access_rev,omitempty"`
	MachineGrants []MachineGrantItem `json:"machine_grants,omitempty"`
	Links         []LinkItem         `json:"links,omitempty"`
}

// A machine by the ID of its key.
type PinnedMachine struct {
	Machine    string `json:"machine"`
	KeyVersion uint32 `json:"key_version"`
	Alg        string `json:"alg"`
	KeyID      string `json:"key_id"`
}

// LinkedMachine is one at either end of a link: a PinnedMachine, or with its ID alone the machine under the key that
// the network's list has for it.
type LinkedMachine struct {
	Machine    string `json:"machine,omitempty"`
	KeyVersion uint32 `json:"key_version,omitempty"`
	Alg        string `json:"alg,omitempty"`
	KeyID      string `json:"key_id,omitempty"`
}

const (
	GranteeMachine = "machine"
	GranteeNetwork = "network"
)

// With GranteeNetwork the kind is all there is.
type MachineGrantee struct {
	Kind string `json:"kind"`
	LinkedMachine
}

type MachineGrantItem struct {
	ID       string         `json:"id"`
	Resource string         `json:"resource"`
	Grantee  MachineGrantee `json:"grantee"`
	NotAfter int64          `json:"not_after"`
}

// Name is protocol.LinkName's text, sealed. State is in the machine's list alone, and absent while idle.
type LinkItem struct {
	ID       string        `json:"id"`
	Host     LinkedMachine `json:"host"`
	Resource string        `json:"resource"`
	Listen   *Listen       `json:"listen,omitempty"`
	NotAfter int64         `json:"not_after"`
	Name     string        `json:"name,omitempty"`
	State    string        `json:"state,omitempty"`
}

type Listen struct {
	Port int    `json:"port"`
	Kind string `json:"kind"`
}

type ShareItem struct {
	ID       string       `json:"id"`
	Resource string       `json:"resource"`
	Grantee  ShareGrantee `json:"grantee"`
	Role     string       `json:"role"`
	NotAfter int64        `json:"not_after"`
	Held     string       `json:"held,omitempty"`
}

type ShareGrantee struct {
	Kind string `json:"kind"`
	Sub  string `json:"sub"`
}

type Attachment struct {
	Resource string `json:"resource"`
	Sub      string `json:"sub"`
	Machine  string `json:"machine,omitempty"`
	Mode     string `json:"mode"`
}

type InventoryAck struct {
	Envelope
	Seq uint64 `json:"seq"`
}

// Open the bytes only through protocol.PermitVerifier.VerifyOperationRequest.
type OperationRequestMsg struct {
	Envelope
	Request string `json:"request"`
	Permit  string `json:"permit"`
	Lock    string `json:"lock,omitempty"`
}

// Sealed and Sig answer a sealed request. The members in the clear answer a document that came in
// the clear: the CP's own share.grant, and every operation on a session below the sealed version.
// Reason is the audit code of a request refused before it was opened, which the CP never relays.
type OperationResult struct {
	Envelope
	RequestID string   `json:"request_id"`
	Sealed    string   `json:"sealed,omitempty"`
	Sig       string   `json:"sig,omitempty"`
	Key       string   `json:"key,omitempty"`
	OpID      string   `json:"op_id,omitempty"`
	State     string   `json:"state,omitempty"`
	Target    *Ref     `json:"target,omitempty"`
	Error     *OpError `json:"error,omitempty"`
	Reason    string   `json:"reason,omitempty"`
	Lock      string   `json:"lock,omitempty"`
}

// The plaintext of a sealed reply.
type OperationReply struct {
	Key       string        `json:"key,omitempty"`
	State     string        `json:"state"`
	OpID      string        `json:"op_id,omitempty"`
	Target    *Ref          `json:"target,omitempty"`
	Error     *OpError      `json:"error,omitempty"`
	Discovery *AppDiscovery `json:"discovery,omitempty"`
	// In the answer to a link.* operation alone.
	Rev string `json:"rev,omitempty"`
}

type PolicyRevoke struct {
	Envelope
	Epoch         uint64   `json:"epoch"`
	PermitIDs     []string `json:"permit_ids"`
	Grants        []string `json:"grants,omitempty"`
	MachineGrants []string `json:"machine_grants,omitempty"`
}

type AgentView struct {
	Envelope
	On bool `json:"on"`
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

type ConnectionOffer struct {
	Envelope
	CID string `json:"cid"`
	SDP string `json:"sdp"`
	HP  string `json:"hp"`
}

// As the control plane sends it to an engine. A browser's has no Peer.
type ConnectionAnswer struct {
	Envelope
	CID  string         `json:"cid"`
	SDP  string         `json:"sdp"`
	Lock string         `json:"lock,omitempty"`
	Peer *PeerSignature `json:"peer,omitempty"`
}

type BrowserConnectionAnswer struct {
	Envelope
	CID  string `json:"cid"`
	SDP  string `json:"sdp"`
	Lock string `json:"lock,omitempty"`
}

type PeerSignature struct {
	Alg string `json:"alg"`
	Key string `json:"key"`
	Sig string `json:"sig"`
}

type PeerConnect struct {
	Envelope
	RID       string `json:"rid"`
	Machine   string `json:"machine"`
	Resource  string `json:"resource"`
	Grant     string `json:"grant"`
	CNF       string `json:"cnf"`
	Transport string `json:"transport"`
}

type PeerHostKey struct {
	Alg        string `json:"alg"`
	Key        string `json:"key"`
	KeyVersion uint32 `json:"key_version"`
}

type PeerConnection struct {
	Envelope
	RID        string      `json:"rid"`
	CID        string      `json:"cid"`
	Permit     string      `json:"permit"`
	HostKey    PeerHostKey `json:"host_key"`
	Transport  string      `json:"transport"`
	ICEServers []ICEServer `json:"ice_servers"`
}

type PeerOffer struct {
	Envelope
	CID string `json:"cid"`
	SDP string `json:"sdp"`
	HP  string `json:"hp"`
}

type PeerAnswer struct {
	Envelope
	CID  string         `json:"cid"`
	SDP  string         `json:"sdp"`
	Peer *PeerSignature `json:"peer,omitempty"`
}

type PeerICE struct {
	Envelope
	CID       string `json:"cid"`
	Candidate string `json:"candidate"`
}

type PeerEstablished struct {
	Envelope
	CID string `json:"cid"`
}

type PeerClosed struct {
	Envelope
	CID    string `json:"cid"`
	Reason string `json:"reason"`
}

// With ICEServers from the control plane, without them from the engine.
type PeerRestart struct {
	Envelope
	CID        string      `json:"cid"`
	ICEServers []ICEServer `json:"ice_servers,omitempty"`
}

type PeerError struct {
	Envelope
	RID  string `json:"rid,omitempty"`
	CID  string `json:"cid,omitempty"`
	Code string `json:"code"`
	Wait int    `json:"wait,omitempty"`
}

type ConnectionICE struct {
	Envelope
	CID       string `json:"cid"`
	Candidate string `json:"candidate"`
}

type EngineConnectionError struct {
	Envelope
	CID    string `json:"cid"`
	Code   string `json:"code"`
	Reason string `json:"reason"`
	Lock   string `json:"lock,omitempty"`
}

type ConnectionEstablished struct {
	Envelope
	CID string `json:"cid"`
}

type ConnectionClosed struct {
	Envelope
	CID    string `json:"cid"`
	Reason string `json:"reason"`
	Lock   string `json:"lock,omitempty"`
}

type Disconnect struct {
	Envelope
	Code   int    `json:"code"`
	Reason string `json:"reason"`
}

type ConnectionOpen struct {
	Envelope
	CID string `json:"cid"`
}

type ConnectionRestart struct {
	Envelope
	CID        string      `json:"cid"`
	ICEServers []ICEServer `json:"ice_servers"`
}

type BrowserConnectionRestart struct {
	Envelope
	CID string `json:"cid"`
}

type ConnectionRestarting struct {
	Envelope
	CID        string      `json:"cid"`
	ICEServers []ICEServer `json:"ice_servers"`
}

type ConnectionDisconnected struct {
	Envelope
	CID string `json:"cid"`
}

type BrowserConnectionError struct {
	Envelope
	CID  string `json:"cid"`
	Code string `json:"code"`
	Lock string `json:"lock,omitempty"`
}

type ConnectionClientError struct {
	Envelope
	CID  string `json:"cid"`
	Code string `json:"code"`
}

// A browser's request for its machine's secret, relayed with the permit that binds its key.
type SecretRequestMsg struct {
	Envelope
	EPK    string `json:"epk"`
	Permit string `json:"permit"`
	Lock   string `json:"lock,omitempty"`
}

// Sealed, Epoch and Sig answer a request the machine took; Reason alone, one it refused.
type SecretResult struct {
	Envelope
	RequestID string `json:"request_id"`
	Sealed    string `json:"sealed,omitempty"`
	Epoch     uint32 `json:"epoch,omitempty"`
	Sig       string `json:"sig,omitempty"`
	Reason    string `json:"reason,omitempty"`
	Lock      string `json:"lock,omitempty"`
}

type BrowserSecretResult struct {
	Envelope
	MachineID string `json:"machine_id"`
	Key       string `json:"key"`
	Sealed    string `json:"sealed,omitempty"`
	Epoch     uint32 `json:"epoch,omitempty"`
	Sig       string `json:"sig,omitempty"`
	Lock      string `json:"lock,omitempty"`
}

// A browser's question about its machine's lock, or Changes for it, with the permit that binds it.
type LockRequestMsg struct {
	Envelope
	Request string `json:"request"`
	Permit  string `json:"permit"`
	Names   bool   `json:"names,omitempty"`
	// From v17: for the lists of other machines' access here and of this one's to others.
	Machines bool `json:"machines,omitempty"`
	// From v17: which roster the browser holds, for the machine's.
	Roster *RosterPlace `json:"roster,omitempty"`
}

type LockResult struct {
	Envelope
	RequestID string `json:"request_id"`
	Sealed    string `json:"sealed,omitempty"`
	Sig       string `json:"sig,omitempty"`
	Reason    string `json:"reason,omitempty"`
}

type BrowserLockResult struct {
	Envelope
	MachineID string `json:"machine_id"`
	Key       string `json:"key"`
	Sealed    string `json:"sealed"`
	Sig       string `json:"sig"`
}

const (
	LockOn      = "on"
	LockOff     = "off"
	LockJoining = "joining"
	LockNone    = "none"
	LockUnknown = "unknown"
)

type LockPlace struct {
	Envelope
	State  string       `json:"state"`
	LockID string       `json:"lock_id,omitempty"`
	Head   string       `json:"head,omitempty"`
	Seq    int          `json:"seq,omitempty"`
	Roster *RosterPlace `json:"roster,omitempty"`
}

type LockAsk struct {
	Envelope
	LockID string       `json:"lock_id"`
	Seq    int          `json:"seq,omitempty"`
	Head   string       `json:"head,omitempty"`
	Roster *RosterPlace `json:"roster,omitempty"`
}

type LockRoster struct {
	Envelope
	Roster string `json:"roster"`
}

type NetworkRoster struct {
	Envelope
	Seq      uint64          `json:"seq"`
	Machines []PinnedMachine `json:"machines"`
}

// The control plane reads it, so it is not a LockTake, which may have the key to the names.
type LockChanges struct {
	Envelope
	LockID  string   `json:"lock_id"`
	Head    string   `json:"head"`
	First   string   `json:"first,omitempty"`
	Genesis string   `json:"genesis,omitempty"`
	Changes []string `json:"changes"`
}

const (
	lockPartItems = 64
	// The cap of a lock.changes, less what is around the statements.
	lockPartBytes = 128<<10 - 1<<10
)

// Add puts the next Change in, and the head it makes, or says that the message has no room for it.
func (m *LockChanges) Add(signed, head string) bool {
	size := len(m.First) + len(signed)
	for _, c := range m.Changes {
		size += len(c)
	}
	if size > lockPartBytes || len(m.Changes) == lockPartItems {
		return false
	}
	m.Changes, m.Head = append(m.Changes, signed), head
	return true
}

// The plaintext a browser seals to a machine's lock key.
type LockTake struct {
	Head     string   `json:"head"`
	First    string   `json:"first,omitempty"`
	Genesis  string   `json:"genesis,omitempty"`
	Changes  []string `json:"changes"`
	NamesKey string   `json:"names_key,omitempty"`
	Roster   string   `json:"roster,omitempty"`
}

// How far one end has got with the list of the machines in the owner's network: none is sequence 0 and
// no head.
type RosterPlace struct {
	Seq  uint32 `json:"seq"`
	Head string `json:"head,omitempty"`
}

// The plaintext of a lock.result.
type LockReport struct {
	State   string   `json:"state"`
	Key     string   `json:"key"`
	LockID  string   `json:"lock_id,omitempty"`
	Head    string   `json:"head,omitempty"`
	Seq     uint32   `json:"seq,omitempty"`
	First   string   `json:"first,omitempty"`
	Genesis string   `json:"genesis,omitempty"`
	Changes []string `json:"changes,omitempty"`
	More    bool     `json:"more,omitempty"`
	Refused string   `json:"refused,omitempty"`
	// Last, once every Change was given. Absent, the machine could not read them; empty, it has none.
	Shares    []LockShare `json:"shares,omitzero"`
	SharesCut bool        `json:"shares_cut,omitempty"`
	// Both only for a browser that asked for names.
	Reads    int    `json:"reads,omitempty"`
	NamesKey string `json:"names_key,omitempty"`
	// As Shares, and only for a browser that asked for them.
	MachineGrants    []LockMachineGrant `json:"machine_grants,omitzero"`
	MachineGrantsCut bool               `json:"machine_grants_cut,omitempty"`
	Links            []LockMachineLink  `json:"links,omitzero"`
	LinksCut         bool               `json:"links_cut,omitempty"`
	// Why the roster handed over was not taken.
	RosterRefused string `json:"roster_refused,omitempty"`
	// Only for a browser that says which roster it holds, and the roster itself where that is another.
	RosterSeq  *uint32 `json:"roster_seq,omitempty"`
	RosterHead string  `json:"roster_head,omitempty"`
	Roster     string  `json:"roster,omitempty"`
}

type LockMachineGrant struct {
	MachineGrantItem
	Ended bool `json:"ended,omitempty"`
}

type LockMachineLink struct {
	LinkItem
	Ended bool `json:"ended,omitempty"`
}

// A share as the machine holds it. Ended, it lets nobody in until the owner proves it again.
type LockShare struct {
	ID       string `json:"id"`
	Resource string `json:"resource"`
	Grantee  string `json:"grantee"`
	Role     string `json:"role"`
	NotAfter int64  `json:"not_after"`
	Held     string `json:"held,omitempty"`
	Ended    bool   `json:"ended,omitempty"`
}

// Sealed and Sig answer a sealed request; the members in the clear answer a machine.update sent
// in the clear to an engine below the sealed version, and nothing else.
type BrowserOperationResult struct {
	Envelope
	MachineID string   `json:"machine_id"`
	Key       string   `json:"key"`
	Sealed    string   `json:"sealed,omitempty"`
	Sig       string   `json:"sig,omitempty"`
	OpID      string   `json:"op_id,omitempty"`
	State     string   `json:"state,omitempty"`
	Target    *Ref     `json:"target,omitempty"`
	Error     *OpError `json:"error,omitempty"`
	Lock      string   `json:"lock,omitempty"`
}

type EnrollmentStartRequest struct {
	DevicePub string   `json:"device_pub"`
	RID       string   `json:"rid"`
	Shown     bool     `json:"shown"`
	Platform  Platform `json:"platform"`
	MAC       string   `json:"mac"`
	Sealed    string   `json:"sealed"`
}

type EnrollmentStartResponse struct {
	EnrollmentID    string `json:"enrollment_id"`
	DeviceCode      string `json:"device_code"`
	EnrollChallenge string `json:"enroll_challenge"`
	ExpiresIn       int    `json:"expires_in"`
	Interval        int    `json:"interval"`
}

type Tenant struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type EnrollmentReplyRequest struct {
	DeviceCode string `json:"device_code"`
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
	Account         string    `json:"account"`
}

type ConnectionCreateRequest struct {
	UserID    string `json:"user_id"`
	MachineID string `json:"machine_id"`
	Resource  string `json:"resource,omitempty"`
	// In place of Resource and ShareID.
	Sessions  bool   `json:"sessions,omitempty"`
	FPB       string `json:"fp_b"`
	Transport string `json:"transport"`
	ShareID   string `json:"share_id,omitempty"`
	Replaces  string `json:"replaces,omitempty"`
}

type LinkOpenRequest struct {
	RID string `json:"rid"`
}

type LinkClaimRequest struct {
	TenantID string `json:"tenant_id"`
	Alias    string `json:"alias"`
}

type LinkClaimResponse struct {
	MachineID  string `json:"machine_id"`
	KeyVersion uint32 `json:"key_version"`
	Alias      string `json:"alias"`
}

type LinkHelloResponse struct {
	Kind   string `json:"kind"`
	Keys   string `json:"keys"`
	MAC    string `json:"mac"`
	Sealed string `json:"sealed"`
}

type LinkReplyRequest struct {
	MAC    string `json:"mac"`
	Sealed string `json:"sealed"`
}

type LinkReplyResponse struct {
	MAC    string `json:"mac"`
	Sealed string `json:"sealed"`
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
	Relay      string      `json:"relay,omitempty"`
	Mode       string      `json:"mode,omitempty"`
}

type ShareView struct {
	ID              string         `json:"id"`
	MachineID       string         `json:"machine_id"`
	MachineAlias    string         `json:"machine_alias,omitempty"`
	Resource        string         `json:"resource"`
	ResourceLabel   string         `json:"resource_label,omitempty"`
	Upstream        *FrameUpstream `json:"upstream,omitempty"`
	Role            string         `json:"role"`
	State           string         `json:"state"`
	Lifetime        int64          `json:"lifetime"`
	CreatedAt       int64          `json:"created_at"`
	InviteExpiresAt int64          `json:"invite_expires_at"`
	Email           string         `json:"email,omitempty"`
	Addressed       bool           `json:"addressed,omitempty"`
	JoinedNotice    bool           `json:"joined_notice,omitempty"`
	OwnerID         string         `json:"owner_id"`
	OwnerName       string         `json:"owner_name"`
	OwnerEmail      string         `json:"owner_email,omitempty"`
	OwnerProvider   string         `json:"owner_provider"`
	GranteeID       string         `json:"grantee_id,omitempty"`
	GranteeName     string         `json:"grantee_name,omitempty"`
	GranteeEmail    string         `json:"grantee_email,omitempty"`
	GranteeProvider string         `json:"grantee_provider,omitempty"`
	GranteeSince    *int64         `json:"grantee_since,omitempty"`
	NotAfter        *int64         `json:"not_after,omitempty"`
	Held            string         `json:"held,omitempty"`
	EndedAt         *int64         `json:"ended_at,omitempty"`
	EndReason       string         `json:"end_reason,omitempty"`
}

type ShareCreateRequest struct {
	MachineID string `json:"machine_id"`
	Resource  string `json:"resource"`
	Role      string `json:"role"`
	Lifetime  int64  `json:"lifetime,omitempty"`
	Email     string `json:"email,omitempty"`
	// Unlike a sealed name, the control plane reads it: the guests must, and have no key.
	SharedName string `json:"shared_name,omitempty"`
}

type ShareCreateResponse struct {
	Share ShareView `json:"share"`
	Token string    `json:"token"`
}

type ShareResponse struct {
	Share ShareView `json:"share"`
}

type ShareListResponse struct {
	Shares []ShareView `json:"shares"`
}

type SharedListResponse struct {
	Shares           []ShareView `json:"shares"`
	InvitationsTotal int64       `json:"invitations_total"`
}

type ShareConfirmRequest struct {
	GranteeID string `json:"grantee_id"`
	Role      string `json:"role"`
	Lifetime  int64  `json:"lifetime"`
}

type ShareRevokeRequest struct{}

type ShareLeaveRequest struct{}

type ShareDismissRequest struct{}

type ShareRepinRequest struct{}

type InvitationRequest struct {
	Token   string `json:"token,omitempty"`
	ShareID string `json:"share_id,omitempty"`
}

type PresenceItem struct {
	Resource string `json:"resource"`
	UserID   string `json:"user_id,omitempty"`
	Mode     string `json:"mode"`
	Name     string `json:"name,omitempty"`
}

type PresenceResponse struct {
	Online     bool           `json:"online"`
	AttachedBy []PresenceItem `json:"attached_by"`
	Shares     []TabShare     `json:"shares,omitempty"`
}

type TabShare struct {
	ID          string `json:"id"`
	GranteeID   string `json:"grantee_id"`
	GranteeName string `json:"grantee_name,omitempty"`
	Role        string `json:"role"`
	State       string `json:"state"`
}

type ReportCreateRequest struct {
	ShareID string `json:"share_id"`
	Reason  string `json:"reason"`
	Text    string `json:"text,omitempty"`
	Token   string `json:"token,omitempty"`
}

type ReportCreateResponse struct {
	ID string `json:"id"`
}

type TabCreateRequest struct {
	UserID    string `json:"user_id"`
	MachineID string `json:"machine_id"`
	Resource  string `json:"resource"`
	ShareID   string `json:"share_id,omitempty"`
	Copy      string `json:"copy,omitempty"`
	Binding   string `json:"binding"`
	OpenID    string `json:"open_id"`
}

type TabCreateResponse struct {
	URL string `json:"url"`
}

type TabCopyRequest struct {
	MachineID string `json:"machine_id"`
	Copy      string `json:"copy"`
}

type TabResolveResponse struct {
	MachineID string `json:"machine_id"`
	Resource  string `json:"resource"`
	ShareID   string `json:"share_id,omitempty"`
}

type TabNonceRequest struct{}

type TabNonceResponse struct {
	Nonce string `json:"nonce"`
}

// D must be absent; the schema lets it through so that the exchange refuses it
// and spends the code.
type TabJWK struct {
	Kty    string   `json:"kty"`
	Crv    string   `json:"crv"`
	X      string   `json:"x"`
	Y      string   `json:"y"`
	D      string   `json:"d,omitempty"`
	Ext    *bool    `json:"ext,omitempty"`
	KeyOps []string `json:"key_ops,omitempty"`
}

type TabSessionRequest struct {
	Code string  `json:"code"`
	O    string  `json:"o,omitempty"`
	JWK  *TabJWK `json:"jwk,omitempty"`
	Sig  string  `json:"sig,omitempty"`
	Run  string  `json:"run,omitempty"`
}

type TabTokenRequest struct {
	Nonce string `json:"nonce"`
	JKT   string `json:"jkt"`
	Sig   string `json:"sig"`
	Run   string `json:"run,omitempty"`
}

const (
	TabLive       = "live"
	TabSignedOut  = "signed_out"
	TabExpired    = "expired"
	TabShareEnded = "share_ended"
	TabGone       = "gone"
	TabReplaced   = "replaced"
	TabRekeyed    = "rekeyed"
)

type TabTokenResponse struct {
	State       string `json:"state"`
	Token       string `json:"token,omitempty"`
	ExpiresIn   int    `json:"expires_in,omitempty"`
	RekeyedFrom string `json:"rekeyed_from,omitempty"`
}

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

type TabConnectionCreateRequest struct {
	FPB       string `json:"fp_b"`
	Transport string `json:"transport"`
	Replaces  string `json:"replaces,omitempty"`
	Nonce     string `json:"nonce"`
	JKT       string `json:"jkt"`
	Sig       string `json:"sig"`
	Run       string `json:"run,omitempty"`
}

type TabRevokeRequest struct {
	Nonce string `json:"nonce"`
	JKT   string `json:"jkt"`
	Sig   string `json:"sig"`
	Run   string `json:"run,omitempty"`
}

type TabChallenge struct {
	Envelope
	Nonce string `json:"nonce"`
}

type TabAuth struct {
	Envelope
	JKT string `json:"jkt"`
	Sig string `json:"sig"`
	Run string `json:"run,omitempty"`
}

type TabCopy struct {
	Envelope
	Copy string `json:"copy"`
}

type RelayUsageResponse struct {
	Own      *RelayPoolUsage `json:"own,omitempty"`
	Shared   *RelayPoolUsage `json:"shared,omitempty"`
	Machines *RelayPoolUsage `json:"machines,omitempty"`
	ResetsAt int64           `json:"resets_at"`
}

type RelayPoolUsage struct {
	Used      int64 `json:"used"`
	Allowance int64 `json:"allowance"`
}

// Request is the sealed bytes for an engine at the sealed version; for one below it, a
// machine.update document in the clear, the only operation such an engine is sent.
type OperationCreateRequest struct {
	MachineID string `json:"machine_id"`
	Key       string `json:"key"`
	Request   string `json:"request"`
	Lock      string `json:"lock,omitempty"`
	Recent    bool   `json:"recent,omitempty"`
}

type SecretCreateRequest struct {
	MachineID string `json:"machine_id"`
	Key       string `json:"key"`
	EPK       string `json:"epk"`
	Lock      string `json:"lock,omitempty"`
}

// The machine key the answer is signed with, as the CP has it.
type SecretCreateResponse struct {
	Key     string  `json:"key"`
	HostKey HostKey `json:"host_key"`
}

type LockCreateRequest struct {
	MachineID string `json:"machine_id"`
	Key       string `json:"key"`
	Request   string `json:"request"`
	Names     bool   `json:"names,omitempty"`
	Machines  bool   `json:"machines,omitempty"`
	// Which roster the browser holds.
	Roster *RosterPlace `json:"roster,omitempty"`
}

type LockCreateResponse struct {
	Key     string  `json:"key"`
	HostKey HostKey `json:"host_key"`
}

type OperationCreateResponse struct {
	Key string `json:"key"`
}

type MachineSummary struct {
	MachineID     string `json:"machine_id"`
	Alias         string `json:"alias"`
	Status        string `json:"status"`
	Online        bool   `json:"online"`
	KeyVersion    uint32 `json:"key_version"`
	LastSeen      *int64 `json:"last_seen,omitempty"`
	EngineVersion string `json:"engine_version,omitempty"`
	RemovedBy     string `json:"removed_by,omitempty"`
	Held          bool   `json:"held,omitempty"`
	Outdated      bool   `json:"outdated,omitempty"`

	Key *MachineKeyID `json:"key,omitempty"`
}

type MachineKeyID struct {
	Alg   string `json:"alg"`
	KeyID string `json:"key_id"`
}

type MeUser struct {
	ID     string `json:"id"`
	Issuer string `json:"issuer"`
	Email  string `json:"email,omitempty"`
	Name   string `json:"name"`
}

type MeResponse struct {
	User                MeUser          `json:"user"`
	Tenant              Tenant          `json:"tenant"`
	StepUpFresh         bool            `json:"step_up_fresh"`
	CPOrigin            string          `json:"cp_origin"`
	SessionID           string          `json:"session_id,omitempty"`
	Notices             []MachineNotice `json:"notices,omitempty"`
	NoticesMore         bool            `json:"notices_more,omitempty"`
	LatestEngineVersion string          `json:"latest_engine_version,omitempty"`
	Sharing             bool            `json:"sharing,omitempty"`
	AppSharing          bool            `json:"app_sharing,omitempty"`
	Lock                bool            `json:"lock,omitempty"`
	OwnTab              bool            `json:"own_tab,omitempty"`
	AgentView           bool            `json:"agent_view,omitempty"`
	// Kept for a dashboard loaded before LEM_PANES was retired, which would otherwise
	// keep version 1.
	Panes        bool          `json:"panes,omitempty"`
	ShortSession *ShortSession `json:"short_session,omitempty"`
	CanTrust     bool          `json:"can_trust,omitempty"`
	ScreenHalf   string        `json:"screen_half,omitempty"`
	SealedNames  bool          `json:"sealed_names,omitempty"`
}

type ShortSession struct {
	EndsAt int64 `json:"ends_at"`
}

type NoticeAckRequest struct {
	Seq uint64 `json:"seq"`
}

// Checked for format only: a connection is authorised when asked for, so naming
// another user's resource here gains nothing.
type WorkspaceTab struct {
	ID        string `json:"id"`
	MachineID string `json:"machine_id"`
	Kind      string `json:"kind"`
	Ref       string `json:"ref"`
}

type WorkspaceState struct {
	V      int            `json:"v"`
	Tabs   []WorkspaceTab `json:"tabs"`
	Layout string         `json:"layout"`
	Panes  []string       `json:"panes"`
	Focus  int            `json:"focus"`
	// Its panes member shares version 1's name, so the two are encoded apart (MarshalJSON).
	V2 *WorkspaceStateV2 `json:"-"`
}

type WorkspaceStateV2 struct {
	Workspaces []WorkspaceItem `json:"workspaces"`
	Panes      []WorkspacePane `json:"panes"`
	Cells      []WorkspaceCell `json:"cells"`
}

type WorkspaceItem struct {
	ID   string `json:"id"`
	Name string `json:"name,omitempty"`
}

// None of it grants anything: a connection is authorised when it is asked for.
type WorkspacePane struct {
	ID        string `json:"id"`
	MachineID string `json:"machine_id"`
	Kind      string `json:"kind"`
	Ref       string `json:"ref"`
	ShareID   string `json:"share_id,omitempty"`
}

type WorkspaceCell struct {
	Workspace int    `json:"workspace"`
	Parent    *int   `json:"parent,omitempty"`
	Weight    int    `json:"weight"`
	Split     string `json:"split,omitempty"`
	Pane      string `json:"pane,omitempty"`
	Away      int    `json:"away,omitempty"`
}

type workspaceV1 WorkspaceState

type workspaceV2 struct {
	V int `json:"v"`
	WorkspaceStateV2
}

// An empty pane list is [], never null.
func (s WorkspaceState) MarshalJSON() ([]byte, error) {
	if s.V != 2 {
		return json.Marshal(workspaceV1(s))
	}
	if s.V2 == nil {
		return nil, errors.New("wire: workspace_state version 2 without its document")
	}
	d := *s.V2
	if d.Workspaces == nil {
		d.Workspaces = []WorkspaceItem{}
	}
	if d.Panes == nil {
		d.Panes = []WorkspacePane{}
	}
	if d.Cells == nil {
		d.Cells = []WorkspaceCell{}
	}
	return json.Marshal(workspaceV2{V: 2, WorkspaceStateV2: d})
}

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

type WorkspaceResponse struct {
	UserID   string         `json:"user_id"`
	Revision uint64         `json:"revision"`
	State    WorkspaceState `json:"state"`
}

type WorkspacePutRequest struct {
	UserID   string         `json:"user_id"`
	Revision uint64         `json:"revision"`
	State    WorkspaceState `json:"state"`
}

type WorkspacePutResponse struct {
	Revision uint64 `json:"revision"`
}

type WorkspaceConflict struct {
	Type     string         `json:"type"`
	Title    string         `json:"title"`
	Status   int            `json:"status"`
	Code     string         `json:"code"`
	UserID   string         `json:"user_id"`
	Revision uint64         `json:"revision"`
	State    WorkspaceState `json:"state"`
}

// Sealed is base64url of bytes only the user's browsers can open.
type SealedDoc struct {
	Revision uint64 `json:"revision"`
	Sealed   string `json:"sealed"`
}

type SealedResponse struct {
	UserID    string     `json:"user_id"`
	Names     *SealedDoc `json:"names,omitempty"`
	Workspace *SealedDoc `json:"workspace,omitempty"`
	Wraps     string     `json:"wraps,omitempty"`
	Replaced  []uint32   `json:"replaced,omitempty"`
}

type SealedPutRequest struct {
	UserID    string     `json:"user_id"`
	Names     *SealedDoc `json:"names,omitempty"`
	Workspace *SealedDoc `json:"workspace,omitempty"`
	Wraps     string     `json:"wraps,omitempty"`
}

type SealedPutResponse struct {
	NamesRevision     uint64 `json:"names_revision,omitempty"`
	WorkspaceRevision uint64 `json:"workspace_revision,omitempty"`
}

type SealedConflict struct {
	Type      string     `json:"type"`
	Title     string     `json:"title"`
	Status    int        `json:"status"`
	Code      string     `json:"code"`
	UserID    string     `json:"user_id"`
	Names     *SealedDoc `json:"names,omitempty"`
	Workspace *SealedDoc `json:"workspace,omitempty"`
	Wraps     string     `json:"wraps,omitempty"`
	Replaced  []uint32   `json:"replaced,omitempty"`
}

type MachineNotice struct {
	Seq          uint64 `json:"seq"`
	Kind         string `json:"kind"`
	MachineID    string `json:"machine_id"`
	Alias        string `json:"alias"`
	CurrentAlias string `json:"current_alias,omitempty"`
	At           int64  `json:"at"`
	Network      string `json:"network,omitempty"`
}

type SessionListResponse struct {
	Provider           string          `json:"provider"`
	Sessions           []SessionInfo   `json:"sessions"`
	MachineChanges     []MachineNotice `json:"machine_changes,omitempty"`
	MachineChangesMore bool            `json:"machine_changes_more,omitempty"`
	// The slugs of the configured providers the user can sign in with.
	Connected []string `json:"connected,omitempty"`
}

// By its sd_ discriminator, never its sid.
type SessionInfo struct {
	SessionID  string `json:"session_id"`
	SignedInAt int64  `json:"signed_in_at"`
	Network    string `json:"network,omitempty"`
	Agent      string `json:"agent,omitempty"`
	Current    bool   `json:"current"`
	Short      bool   `json:"short,omitempty"`
}

type SessionTrustRequest struct{}

type SessionUntrustRequest struct{}

type LogoutAllRequest struct{}

type LogoutOthersRequest struct{}

type IdentityDisconnectRequest struct{}

type MachineListResponse struct {
	Machines []MachineSummary `json:"machines"`
}

type ResourceListResponse struct {
	MachineID     string               `json:"machine_id"`
	StateID       string               `json:"state_id"`
	Seq           uint64               `json:"seq"`
	Resources     []InventoryItem      `json:"resources"`
	Unknown       []Ref                `json:"unknown"`
	TerminalsLack []string             `json:"terminals_lack,omitempty"`
	AccessRev     string               `json:"access_rev,omitempty"`
	MachineGrants []ListedMachineGrant `json:"machine_grants,omitempty"`
	Links         []LinkItem           `json:"links,omitempty"`
	Attached      []MachineAttachment  `json:"attached,omitempty"`
}

type MachineAttachment struct {
	Resource string `json:"resource"`
	Machine  string `json:"machine"`
}

type ListedMachineGrant struct {
	MachineGrantItem
	Ending bool `json:"ending,omitempty"`
}

type MachineRevokeRequest struct{}

type MachineGrantRevokeRequest struct{}

type MachineCopySeenRequest struct{}

type MachineLeaveChallengeRequest struct{}

type MachineLeaveChallengeResponse struct {
	Challenge string `json:"challenge"`
}

type MachineLeaveRequest struct {
	Challenge string `json:"challenge"`
	Sig       string `json:"sig"`
}

type MachineRenameRequest struct {
	Alias string `json:"alias"`
}

type LogoutRequest struct{}

type Problem struct {
	Type    string `json:"type"`
	Title   string `json:"title"`
	Status  int    `json:"status"`
	Code    string `json:"code"`
	Contact string `json:"contact,omitempty"`
	Limit   string `json:"limit,omitempty"`
	Scope   string `json:"scope,omitempty"`
}

const ScopeNetwork = "network"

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
	Rows       *bool          `json:"rows,omitempty"`
	Look       *TermLook      `json:"look,omitempty"`
	Path       string         `json:"path,omitempty"`
	Hash       string         `json:"hash,omitempty"`
	PageKey    string         `json:"page_key,omitempty"`
}

// TermLook is how this browser draws a terminal (schema type term_look).
type TermLook struct {
	BG     string     `json:"bg"`
	FG     string     `json:"fg"`
	Cursor string     `json:"cursor"`
	Sel    string     `json:"sel"`
	ANSI   []string   `json:"ansi"`
	Font   string     `json:"font,omitempty"`
	Size   *int       `json:"size,omitempty"`
	LH     int        `json:"lh"`
	Weight int        `json:"weight"`
	Pad    int        `json:"pad"`
	Shape  string     `json:"shape"`
	Agent  *AgentLook `json:"agent,omitempty"`
}

// AgentLook is how a terminal's Agent view is drawn (term_look's agent).
type AgentLook struct {
	Scheme string `json:"scheme"`
	Size   int    `json:"size"`
	Mono   bool   `json:"mono"`
}

type FrameLook struct {
	FrameEnvelope
	Look TermLook `json:"look"`
}

type FrameCopy struct {
	FrameEnvelope
	Allow  bool  `json:"allow"`
	Off    *bool `json:"off,omitempty"`
	Paused *bool `json:"paused,omitempty"`
}

type FrameKeys struct {
	FrameEnvelope
	Has bool `json:"has"`
}

type FrameFocusOut struct{ FrameEnvelope }

type FrameCopySupported struct{ FrameEnvelope }

type FrameViewSize struct {
	FrameEnvelope
	CID  string `json:"cid"`
	Cols int    `json:"cols"`
	Rows int    `json:"rows"`
}

type FrameStreamEnd struct {
	FrameEnvelope
	CID    string `json:"cid"`
	Reason string `json:"reason"`
}

type FrameContent struct {
	FrameEnvelope
	S string `json:"s"`
}

type FrameTitle struct {
	FrameEnvelope
	S string `json:"s"`
}

type FrameBell struct{ FrameEnvelope }

// FrameLink is a terminal frame's word that the user pressed a link to the
// machine itself: its port, and its path when that fits an app's.
type FrameLink struct {
	FrameEnvelope
	Port int    `json:"port"`
	Path string `json:"path,omitempty"`
	Hash string `json:"hash,omitempty"`
}

// FrameGo moves an open app pane's content frame to a page the user chose
// in D's question about a pressed link.
type FrameGo struct {
	FrameEnvelope
	Path string `json:"path"`
	Hash string `json:"hash,omitempty"`
}

// FrameAt is an app frame's word to its own tab's shell of where its
// content frame is.
type FrameAt struct {
	FrameEnvelope
	Path string `json:"path"`
	Hash string `json:"hash,omitempty"`
}

type FrameStatus struct {
	FrameEnvelope
	S string `json:"s"`
}

type FrameCopyAsk struct{ FrameEnvelope }

// FrameOpenAsk is a terminal frame's word that a program on its machine wants
// a web page opened.
type FrameOpenAsk struct {
	FrameEnvelope
	ID  string `json:"id"`
	URL string `json:"url"`
}

type FrameOpenGone struct {
	FrameEnvelope
	ID string `json:"id"`
}

type FrameOpenAnswer struct {
	FrameEnvelope
	ID    string `json:"id"`
	State string `json:"state"`
}

// FrameOpenReturn is the address a sign-in ended on, for the program that asked for it.
type FrameOpenReturn struct {
	FrameEnvelope
	ID  string `json:"id"`
	URL string `json:"url"`
}

type FrameOpenReturned struct {
	FrameEnvelope
	ID string `json:"id"`
	OK bool   `json:"ok"`
}

type FramePing struct{ FrameEnvelope }

type FramePong struct{ FrameEnvelope }

type FrameFiles struct{ FrameEnvelope }

type FrameAgentAsk struct{ FrameEnvelope }

type FrameAgentStart struct {
	FrameEnvelope
	Do    string `json:"do"`
	Agent string `json:"agent,omitempty"`
	Again bool   `json:"again,omitempty"`
	Text  string `json:"text,omitempty"`
}

type FrameAgentStarted struct {
	FrameEnvelope
	Is string `json:"is"`
}

type FrameAgentSetup struct {
	FrameEnvelope
	On bool `json:"on"`
}

type FrameKept struct {
	FrameEnvelope
	On bool `json:"on"`
}

type FrameAgent struct {
	FrameEnvelope
	State   string `json:"state"`
	Layout  string `json:"layout"`
	Session string `json:"session,omitempty"`
}

type FrameAgentPanes struct {
	FrameEnvelope
	Panes string `json:"panes"`
}

type FrameAgentSession struct {
	FrameEnvelope
	Session string `json:"session"`
}

type FrameSessionsAsk struct {
	FrameEnvelope
	On    bool   `json:"on"`
	Panes string `json:"panes,omitempty"`
}

// FrameSessions is a machine's live agent sessions, or why the frame has none to tell.
type FrameSessions struct {
	FrameEnvelope
	S string `json:"s"`
	// With "list" only; never nil there.
	Sessions *[]FrameSession `json:"sessions,omitempty"`
	More     *bool           `json:"more,omitempty"`
	Agents   []string        `json:"agents,omitempty"`
}

type FrameSession struct {
	Terminal  string   `json:"terminal"`
	Title     string   `json:"title"`
	Folder    string   `json:"folder"`
	State     string   `json:"state"`
	Since     int64    `json:"since"`
	Session   string   `json:"session,omitempty"`
	Terminals []string `json:"terminals,omitempty"`
}

type FrameAgentLayout struct {
	FrameEnvelope
	Layout string `json:"layout"`
}

type FrameOverhang struct {
	FrameEnvelope
	Px int `json:"px"`
}

type FrameAgentPush struct {
	FrameEnvelope
	Endpoint string `json:"endpoint"`
	P256DH   string `json:"p256dh"`
	Auth     string `json:"auth"`
	Key      string `json:"key"`
}

type SavedScreen struct {
	At     int64  `json:"at"`
	Sealed string `json:"sealed"`
}

type FrameScreen struct {
	FrameEnvelope
	Key   string       `json:"key"`
	Saved *SavedScreen `json:"saved,omitempty"`
}

type FrameScreenOff struct{ FrameEnvelope }

type FrameScreenKeep struct {
	FrameEnvelope
	At     int64  `json:"at"`
	Sealed string `json:"sealed,omitempty"`
}

type FrameAgentUnpush struct {
	FrameEnvelope
	Endpoint string `json:"endpoint"`
}

type FrameWheel struct {
	FrameEnvelope
	X     int   `json:"x"`
	Y     int   `json:"y"`
	DX    int   `json:"dx"`
	DY    int   `json:"dy"`
	Unit  int   `json:"unit"`
	WX    *int  `json:"wx,omitempty"`
	WY    *int  `json:"wy,omitempty"`
	Left  *bool `json:"left,omitempty"`
	Up    *bool `json:"up,omitempty"`
	Shift *bool `json:"shift,omitempty"`
	Alt   *bool `json:"alt,omitempty"`
}

type FrameTouch struct {
	FrameEnvelope
	Phase string `json:"phase"`
	X     int    `json:"x"`
	Y     int    `json:"y"`
	DX    int    `json:"dx"`
	DY    int    `json:"dy"`
	Left  *bool  `json:"left,omitempty"`
	Up    *bool  `json:"up,omitempty"`
	At    int    `json:"at"`
}

type FrameTimingsAsk struct {
	FrameEnvelope
	Reset *bool `json:"reset,omitempty"`
}

// Timing is one kind of a terminal frame's speed figures, in whole milliseconds.
type Timing struct {
	N   int `json:"n"`
	P50 int `json:"p50"`
	P95 int `json:"p95"`
}

// Opening is a terminal frame's own opening, in whole milliseconds a step; a step not yet known
// is absent.
type Opening struct {
	Files   *int `json:"files,omitempty"`
	Signal  *int `json:"signal,omitempty"`
	Connect *int `json:"connect,omitempty"`
	Screen  *int `json:"screen,omitempty"`
}

type FrameTimings struct {
	FrameEnvelope
	R       string   `json:"r"`
	Key     Timing   `json:"key"`
	Open    Timing   `json:"open"`
	Back    Timing   `json:"back"`
	Opening *Opening `json:"opening,omitempty"`
}

type FramePrepare struct{ FrameEnvelope }

type FrameOffer struct {
	FrameEnvelope
	CID        string      `json:"cid"`
	SDP        string      `json:"sdp"`
	ICEServers []ICEServer `json:"ice_servers"`
	Transport  string      `json:"transport"`
	Mode       string      `json:"mode,omitempty"`
}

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

type FrameFocus struct{ FrameEnvelope }

type FrameCleared struct{ FrameEnvelope }

type FrameClearFailed struct{ FrameEnvelope }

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

type EmptyArgs struct{}

type RenameArgs struct {
	Label string `json:"label"`
}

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
	Key      string             `json:"key"`
	NotAfter uint64             `json:"not_after,omitempty"`
	Kind     string             `json:"kind"`
	Target   Ref                `json:"target"`
	Args     TerminalCreateArgs `json:"args"`
}

type TerminalStop struct {
	Key      string    `json:"key"`
	NotAfter uint64    `json:"not_after,omitempty"`
	Kind     string    `json:"kind"`
	Target   Ref       `json:"target"`
	Args     EmptyArgs `json:"args"`
}

type AppCreate struct {
	Key      string        `json:"key"`
	NotAfter uint64        `json:"not_after,omitempty"`
	Kind     string        `json:"kind"`
	Target   Ref           `json:"target"`
	Args     AppCreateArgs `json:"args"`
}

type AppDelete struct {
	Key      string    `json:"key"`
	NotAfter uint64    `json:"not_after,omitempty"`
	Kind     string    `json:"kind"`
	Target   Ref       `json:"target"`
	Args     EmptyArgs `json:"args"`
}

type TerminalRename struct {
	Key      string     `json:"key"`
	NotAfter uint64     `json:"not_after,omitempty"`
	Kind     string     `json:"kind"`
	Target   Ref        `json:"target"`
	Args     RenameArgs `json:"args"`
}

type AppRename struct {
	Key      string     `json:"key"`
	NotAfter uint64     `json:"not_after,omitempty"`
	Kind     string     `json:"kind"`
	Target   Ref        `json:"target"`
	Args     RenameArgs `json:"args"`
}

type AppDiscover struct {
	Key      string    `json:"key"`
	NotAfter uint64    `json:"not_after,omitempty"`
	Kind     string    `json:"kind"`
	Target   Ref       `json:"target"`
	Args     EmptyArgs `json:"args"`
}

type MachineUpdate struct {
	Key      string            `json:"key"`
	NotAfter uint64            `json:"not_after,omitempty"`
	Kind     string            `json:"kind"`
	Target   Ref               `json:"target"`
	Args     MachineUpdateArgs `json:"args"`
}

type MachineUpdateArgs struct {
	Version string `json:"version"`
}

type LockStart struct {
	Key      string        `json:"key"`
	NotAfter uint64        `json:"not_after"`
	Kind     string        `json:"kind"`
	Target   Ref           `json:"target"`
	Args     LockStartArgs `json:"args"`
}

type LockStartArgs struct {
	LockID  string `json:"lock_id"`
	Head    string `json:"head"`
	Genesis string `json:"genesis"`
}

type TerminalsRestart struct {
	Key      string    `json:"key"`
	NotAfter uint64    `json:"not_after"`
	Kind     string    `json:"kind"`
	Target   Ref       `json:"target"`
	Args     EmptyArgs `json:"args"`
}

// The arguments are an app's, but for the name, which is typed in a command.
type ServiceCreate struct {
	Key      string        `json:"key"`
	NotAfter uint64        `json:"not_after"`
	Kind     string        `json:"kind"`
	Target   Ref           `json:"target"`
	Args     AppCreateArgs `json:"args"`
}

type ServiceDelete struct {
	Key      string    `json:"key"`
	NotAfter uint64    `json:"not_after"`
	Kind     string    `json:"kind"`
	Target   Ref       `json:"target"`
	Args     EmptyArgs `json:"args"`
}

type ServiceRename struct {
	Key      string     `json:"key"`
	NotAfter uint64     `json:"not_after"`
	Kind     string     `json:"kind"`
	Target   Ref        `json:"target"`
	Args     RenameArgs `json:"args"`
}

type LinkGrant struct {
	Key      string        `json:"key"`
	NotAfter uint64        `json:"not_after"`
	Kind     string        `json:"kind"`
	Target   Ref           `json:"target"`
	Args     LinkGrantArgs `json:"args"`
}

type LinkGrantArgs struct {
	Rev      string         `json:"rev"`
	GrantID  string         `json:"grant_id"`
	Grantee  MachineGrantee `json:"grantee"`
	NotAfter int64          `json:"not_after"`
	Display  string         `json:"display"`
}

type LinkRenew struct {
	Key      string        `json:"key"`
	NotAfter uint64        `json:"not_after"`
	Kind     string        `json:"kind"`
	Target   Ref           `json:"target"`
	Args     LinkRenewArgs `json:"args"`
}

type LinkRenewArgs struct {
	Rev      string `json:"rev"`
	GrantID  string `json:"grant_id"`
	NotAfter int64  `json:"not_after"`
	Keep     bool   `json:"keep,omitempty"`
}

type LinkRevoke struct {
	Key      string         `json:"key"`
	NotAfter uint64         `json:"not_after"`
	Kind     string         `json:"kind"`
	Target   Ref            `json:"target"`
	Args     LinkRevokeArgs `json:"args"`
}

type LinkRevokeArgs struct {
	GrantID string `json:"grant_id"`
}

type LinkSet struct {
	Key      string      `json:"key"`
	NotAfter uint64      `json:"not_after"`
	Kind     string      `json:"kind"`
	Target   Ref         `json:"target"`
	Args     LinkSetArgs `json:"args"`
}

type LinkSetArgs struct {
	Rev         string        `json:"rev"`
	LinkID      string        `json:"link_id"`
	Host        LinkedMachine `json:"host"`
	Resource    string        `json:"resource"`
	Name        string        `json:"name"`
	MachineName string        `json:"machine_name"`
	NotAfter    int64         `json:"not_after"`
	Listen      *Listen       `json:"listen,omitempty"`
}

type LinkRemove struct {
	Key      string         `json:"key"`
	NotAfter uint64         `json:"not_after"`
	Kind     string         `json:"kind"`
	Target   Ref            `json:"target"`
	Args     LinkRemoveArgs `json:"args"`
}

type LinkRemoveArgs struct {
	LinkID string `json:"link_id"`
}

type ShareGrant struct {
	Key      string         `json:"key"`
	NotAfter uint64         `json:"not_after,omitempty"`
	Kind     string         `json:"kind"`
	Target   Ref            `json:"target"`
	Args     ShareGrantArgs `json:"args"`
}

type ShareGrantArgs struct {
	GrantID  string       `json:"grant_id"`
	Grantee  ShareGrantee `json:"grantee"`
	Role     string       `json:"role"`
	NotAfter int64        `json:"not_after"`
	Display  string       `json:"display,omitempty"`
	Repin    bool         `json:"repin,omitempty"`
}

var _ json.Marshaler = ListenerUID{}
