// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Decoding is strict everywhere: no member duplicated even under ASCII case
// folding, no unknown member or type, canonical integers, every value within its caps.
package wire

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strconv"
	"strings"

	"github.com/lem-app/lem/internal/protocol"
)

const (
	ChanControl   = "control"
	ChanSignaling = "signaling"
	ChanHTTP      = "http"
	ChanFrame     = "frame"
	ChanOperation = "operation"
)

const Version = 1

// auth.*, hello and hello_ack are frozen at 1.
const (
	VersionSharing   = 2
	VersionDiscovery = 3
	// Engines at 2 and 3 accept an app grant without the controls sharing an app
	// needs, so app grants and app guest permits go only to a session at 4.
	VersionAppSharing = 4
	VersionRestart    = 5
	// machine.update: the owner asks the engine to update itself.
	VersionUpdate = 6
	// agent_view: whether the owner's account has the agent view.
	VersionAgentView = 7
	// 8 and 9 are retired: no engine or control plane offers them. They made each operation and
	// connection wait on a browser key that every machine had to approve first.
	//
	// Operations sealed under the machine's secret and answered with sealed replies the machine
	// signs. An engine at this version runs no operation in the clear but the control plane's own
	// share.grant, so a session below it gets clear documents, and only machine.update.
	VersionSealed = 10
	// What a browser shows a machine with Lock on, and the lock.* messages.
	VersionLock = 11
	// Names sealed by the machine: an inventory item's name, beside a label that says only what it is.
	VersionNames = 12
	// What the owner calls each passkey of a lock: a lock.request may ask for the key that opens it.
	VersionLockNames = 13
	// What a terminal holder left running from an older release lacks, and terminals.restart.
	VersionTerminals = 14
	// The engine admits a connection permit for the machine's list of sessions alone.
	VersionSessionsList = 15
	// The control plane's copy of a lock's signed Changes: lock.place, lock.ask and lock.changes.
	VersionLockCopy = 16
	// One machine may reach a service of another: its access, and the connections between machines.
	VersionMachines = 17
	MaxVersion      = VersionMachines

	// The newest that either end offers. What is past it is in the schema and in use nowhere.
	NewestOffered = VersionLockCopy
)

// What a sealed name's item has as its label. A dashboard loaded before there were sealed names
// takes no item without one, and the schema has a first version for a member but no last.
func ConstantLabel(kind string) string {
	switch kind {
	case "app":
		return "App"
	case "service":
		return "Service"
	}
	return "Terminal"
}

const (
	HeldListenerChanged = "listener_changed"
	ModeUse             = "use"
	AppChangedText      = "app changed"
)

// The signaling channel reuses these numbers with its own meanings.
const (
	CloseReauth     = 4000
	CloseAuthFailed = 4001
	CloseProtocol   = 4002
	CloseVersion    = 4003 // no common version: the engine retries on its normal backoff, never resetting it
	CloseSuperseded = 4009
	CloseRevoked    = 4010
)

const (
	SignalingReconnect    = 4000
	SignalingSessionEnded = 4001
	SignalingProtocol     = 4002
	SignalingUserMismatch = 4003
)

type key struct{ channel, name string }

var registry = map[key]reflect.Type{}
var names = map[key]string{}

func reg(channel, name string, v any) {
	t := reflect.TypeOf(v)
	registry[key{channel, name}] = t
	names[key{channel, t.Name()}] = name
}

func init() {
	for _, r := range []struct {
		name string
		v    any
	}{
		{"auth.challenge", AuthChallenge{}}, {"auth.response", AuthResponse{}}, {"auth.ok", AuthOK{}},
		{"hello", Hello{}}, {"hello_ack", HelloAck{}}, {"engine.notice", EngineNotice{}}, {"continuity.ack", ContinuityAck{}},
		{"heartbeat", Heartbeat{}}, {"inventory.snapshot", InventorySnapshot{}}, {"inventory.ack", InventoryAck{}},
		{"operation.request", OperationRequestMsg{}}, {"operation.result", OperationResult{}},
		{"secret.request", SecretRequestMsg{}}, {"secret.result", SecretResult{}},
		{"lock.request", LockRequestMsg{}}, {"lock.result", LockResult{}},
		{"lock.place", LockPlace{}}, {"lock.ask", LockAsk{}}, {"lock.changes", LockChanges{}},
		{"lock.roster", LockRoster{}}, {"network.roster", NetworkRoster{}},
		{"policy.revoke", PolicyRevoke{}}, {"lease.extend", LeaseExtend{}},
		{"connection.request", ConnectionRequest{}}, {"connection.offer", ConnectionOffer{}},
		{"connection.answer", ConnectionAnswer{}}, {"connection.ice", ConnectionICE{}},
		{"connection.error", EngineConnectionError{}}, {"connection.established", ConnectionEstablished{}},
		{"connection.closed", ConnectionClosed{}}, {"disconnect", Disconnect{}},
		{"connection.restart", ConnectionRestart{}}, {"connection.disconnected", ConnectionDisconnected{}},
		{"agent_view", AgentView{}},
		{"peer.connect", PeerConnect{}}, {"peer.connection", PeerConnection{}}, {"peer.offer", PeerOffer{}},
		{"peer.answer", PeerAnswer{}}, {"peer.ice", PeerICE{}}, {"peer.established", PeerEstablished{}},
		{"peer.closed", PeerClosed{}}, {"peer.restart", PeerRestart{}}, {"peer.error", PeerError{}},
	} {
		reg(ChanControl, r.name, r.v)
	}
	for _, r := range []struct {
		name string
		v    any
	}{
		{"connection.open", ConnectionOpen{}}, {"connection.offer", ConnectionOffer{}},
		{"connection.answer", BrowserConnectionAnswer{}}, {"connection.ice", ConnectionICE{}},
		{"connection.error", BrowserConnectionError{}}, {"connection.established", ConnectionEstablished{}},
		{"connection.closed", ConnectionClosed{}}, {"connection.client_error", ConnectionClientError{}},
		{"operation.result", BrowserOperationResult{}}, {"secret.result", BrowserSecretResult{}}, {"lock.result", BrowserLockResult{}}, {"heartbeat", Heartbeat{}},
		{"tab.challenge", TabChallenge{}}, {"tab.auth", TabAuth{}}, {"tab.copy", TabCopy{}},
		{"connection.restart", BrowserConnectionRestart{}}, {"connection.restarting", ConnectionRestarting{}},
		{"connection.disconnected", ConnectionDisconnected{}},
	} {
		reg(ChanSignaling, r.name, r.v)
	}
	for _, r := range []struct {
		name string
		v    any
	}{
		{"enrollment.start.request", EnrollmentStartRequest{}}, {"enrollment.start.response", EnrollmentStartResponse{}},
		{"enrollment.reply.request", EnrollmentReplyRequest{}},
		{"enrollment.confirm.request", EnrollmentConfirmRequest{}}, {"enrollment.confirm.response", EnrollmentConfirmResponse{}},
		{"link.open.request", LinkOpenRequest{}},
		{"link.claim.request", LinkClaimRequest{}}, {"link.claim.response", LinkClaimResponse{}},
		{"link.hello.response", LinkHelloResponse{}}, {"link.reply.request", LinkReplyRequest{}},
		{"link.reply.response", LinkReplyResponse{}},
		{"connection.create.request", ConnectionCreateRequest{}}, {"connection.create.response", ConnectionCreateResponse{}},
		{"operation.create.request", OperationCreateRequest{}}, {"operation.create.response", OperationCreateResponse{}},
		{"secret.create.request", SecretCreateRequest{}}, {"secret.create.response", SecretCreateResponse{}},
		{"lock.create.request", LockCreateRequest{}}, {"lock.create.response", LockCreateResponse{}},
		{"machine.list.response", MachineListResponse{}}, {"resource.list.response", ResourceListResponse{}},
		{"me.response", MeResponse{}},
		{"auth.logout.request", LogoutRequest{}}, {"machine.revoke.request", MachineRevokeRequest{}},
		{"machine.grant.revoke.request", MachineGrantRevokeRequest{}}, {"machine.copy_seen.request", MachineCopySeenRequest{}}, {"problem", Problem{}},
		{"machine.leave.challenge.request", MachineLeaveChallengeRequest{}},
		{"machine.leave.challenge.response", MachineLeaveChallengeResponse{}}, {"machine.leave.request", MachineLeaveRequest{}},
		{"machine.rename.request", MachineRenameRequest{}},
		{"auth.logout_all.request", LogoutAllRequest{}}, {"auth.logout_others.request", LogoutOthersRequest{}},
		{"session.trust.request", SessionTrustRequest{}}, {"session.untrust.request", SessionUntrustRequest{}},
		{"session.list.response", SessionListResponse{}},
		{"identity.disconnect.request", IdentityDisconnectRequest{}},
		{"relay.usage.response", RelayUsageResponse{}}, {"notice.ack.request", NoticeAckRequest{}},
		{"workspace.response", WorkspaceResponse{}}, {"workspace.put.request", WorkspacePutRequest{}},
		{"workspace.put.response", WorkspacePutResponse{}}, {"workspace.conflict", WorkspaceConflict{}},
		{"sealed.response", SealedResponse{}}, {"sealed.put.request", SealedPutRequest{}},
		{"sealed.put.response", SealedPutResponse{}}, {"sealed.conflict", SealedConflict{}},
		{"share.create.request", ShareCreateRequest{}}, {"share.create.response", ShareCreateResponse{}},
		{"share.response", ShareResponse{}}, {"share.list.response", ShareListResponse{}},
		{"shared.list.response", SharedListResponse{}}, {"share.confirm.request", ShareConfirmRequest{}},
		{"share.revoke.request", ShareRevokeRequest{}}, {"share.leave.request", ShareLeaveRequest{}},
		{"share.dismiss.request", ShareDismissRequest{}}, {"share.repin.request", ShareRepinRequest{}},
		{"invitation.request", InvitationRequest{}}, {"presence.response", PresenceResponse{}},
		{"report.create.request", ReportCreateRequest{}}, {"report.create.response", ReportCreateResponse{}},
		{"tab.create.request", TabCreateRequest{}}, {"tab.create.response", TabCreateResponse{}},
		{"tab.copy.request", TabCopyRequest{}}, {"tab.resolve.response", TabResolveResponse{}},
		{"tab.nonce.request", TabNonceRequest{}}, {"tab.nonce.response", TabNonceResponse{}},
		{"tab.session.request", TabSessionRequest{}}, {"tab.token.request", TabTokenRequest{}},
		{"tab.token.response", TabTokenResponse{}}, {"tab.me.response", TabMeResponse{}},
		{"tab.connection.create.request", TabConnectionCreateRequest{}}, {"tab.revoke.request", TabRevokeRequest{}},
	} {
		reg(ChanHTTP, r.name, r.v)
	}
	for _, r := range []struct {
		name string
		v    any
	}{
		{"init", FrameInit{}}, {"prepare", FramePrepare{}}, {"offer", FrameOffer{}}, {"restart", FrameRestart{}}, {"ice", FrameICE{}},
		{"close", FrameClose{}}, {"ready", FrameReady{}}, {"fp", FrameFP{}}, {"answer", FrameAnswer{}},
		{"state", FrameState{}}, {"clear", FrameClear{}}, {"cleared", FrameCleared{}},
		{"clear_failed", FrameClearFailed{}}, {"copy", FrameCopy{}}, {"focus", FrameFocus{}}, {"copy_ask", FrameCopyAsk{}}, {"open_ask", FrameOpenAsk{}}, {"open_answer", FrameOpenAnswer{}}, {"open_gone", FrameOpenGone{}}, {"open_return", FrameOpenReturn{}}, {"open_returned", FrameOpenReturned{}},
		{"keys", FrameKeys{}}, {"focus_out", FrameFocusOut{}}, {"copy_supported", FrameCopySupported{}}, {"kept", FrameKept{}}, {"view_size", FrameViewSize{}}, {"stream_end", FrameStreamEnd{}},
		{"content", FrameContent{}}, {"title", FrameTitle{}}, {"bell", FrameBell{}}, {"link", FrameLink{}}, {"go", FrameGo{}}, {"at", FrameAt{}}, {"status", FrameStatus{}},
		{"ping", FramePing{}}, {"pong", FramePong{}}, {"timings_ask", FrameTimingsAsk{}}, {"files", FrameFiles{}}, {"agent_ask", FrameAgentAsk{}}, {"agent_start", FrameAgentStart{}}, {"agent_started", FrameAgentStarted{}}, {"agent_setup", FrameAgentSetup{}}, {"agent", FrameAgent{}}, {"agent_panes", FrameAgentPanes{}}, {"agent_session", FrameAgentSession{}}, {"agent_layout", FrameAgentLayout{}}, {"overhang", FrameOverhang{}}, {"sessions_ask", FrameSessionsAsk{}}, {"sessions", FrameSessions{}}, {"screen", FrameScreen{}}, {"screen_off", FrameScreenOff{}}, {"screen_keep", FrameScreenKeep{}}, {"agent_push", FrameAgentPush{}}, {"agent_unpush", FrameAgentUnpush{}}, {"timings", FrameTimings{}}, {"wheel", FrameWheel{}}, {"touch", FrameTouch{}}, {"look", FrameLook{}},
	} {
		reg(ChanFrame, r.name, r.v)
	}
	for _, r := range []struct {
		name string
		v    any
	}{
		{"terminal.create", TerminalCreate{}}, {"terminal.stop", TerminalStop{}},
		{"app.create", AppCreate{}}, {"app.delete", AppDelete{}}, {"app.discover", AppDiscover{}},
		{"terminal.rename", TerminalRename{}}, {"app.rename", AppRename{}},
		{"share.grant", ShareGrant{}}, {"machine.update", MachineUpdate{}}, {"lock.start", LockStart{}},
		{"terminals.restart", TerminalsRestart{}},
		{"service.create", ServiceCreate{}}, {"service.delete", ServiceDelete{}}, {"service.rename", ServiceRename{}},
		{"link.grant", LinkGrant{}}, {"link.renew", LinkRenew{}}, {"link.revoke", LinkRevoke{}},
		{"link.set", LinkSet{}}, {"link.remove", LinkRemove{}},
	} {
		reg(ChanOperation, r.name, r.v)
	}
}

func Validate(channel, name string, raw []byte) (string, error) {
	return validateAt(channel, name, raw, 0)
}

// Validate checks an operation document at MaxVersion; this also refuses what the
// carrying session's version does not define.
func ValidateOperationAt(raw []byte, version int) (string, error) {
	if version < Version || version > MaxVersion {
		return "", errAt(ChanOperation, "no control version %d", version)
	}
	return validateAt(ChanOperation, "", raw, version)
}

func DecodeOperationAt(raw []byte, version int) (any, error) {
	if _, err := ValidateOperationAt(raw, version); err != nil {
		return nil, err
	}
	return Decode(ChanOperation, "", raw)
}

func EncodeOperationAt(version int, doc any) ([]byte, error) {
	b, err := Encode(ChanOperation, doc)
	if err != nil {
		return nil, err
	}
	if _, err := ValidateOperationAt(b, version); err != nil {
		return nil, err
	}
	return b, nil
}

func validateAt(channel, name string, raw []byte, at int) (string, error) {
	c, ok := theSchema.Channel(channel)
	if !ok {
		return "", errAt(channel, "unknown channel")
	}
	if len(raw) > c.MaxBytes {
		return "", errAt(channel, "message of %d bytes over the %d cap", len(raw), c.MaxBytes)
	}
	if c.Discriminator == "" {
		m, ok := c.Message(name)
		if !ok {
			return "", errAt(channel, "unknown body %q", name)
		}
		if m.Empty {
			if len(raw) != 0 {
				return "", errAt(name, "body must be empty")
			}
			return name, nil
		}
		if m.MaxBytes > 0 && len(raw) > m.MaxBytes {
			return "", errAt(name, "body of %d bytes over the %d cap", len(raw), m.MaxBytes)
		}
		doc, err := protocol.ParseStrictObject(raw)
		if err != nil {
			return "", errAt(name, "%v", err)
		}
		return name, theSchema.checkMessage(nil, m, doc, name, MaxVersion)
	}
	if name != "" {
		return "", errAt(channel, "enveloped channel: the message names itself")
	}
	doc, err := protocol.ParseStrictObject(raw)
	if err != nil {
		return "", errAt(channel, "%v", err)
	}
	var disc string
	if d, ok := doc[c.Discriminator]; ok {
		disc, err = decodeString(d)
	}
	if err != nil || disc == "" {
		return "", errAt(channel+"."+c.Discriminator, "missing or not a string")
	}
	m, ok := c.Message(disc)
	if !ok {
		return "", errAt(channel+"."+c.Discriminator, "unknown message type %q", disc)
	}
	if m.MaxBytes > 0 && len(raw) > m.MaxBytes {
		return "", errAt(disc, "message of %d bytes over the %d cap", len(raw), m.MaxBytes)
	}
	v := MaxVersion
	if at != 0 {
		v = at
	} else if raw, ok := doc["v"]; ok {
		if n, err := strconv.Atoi(string(raw)); err == nil && canonicalUint.Match(raw) {
			v = n
		}
	}
	if m.Frozen && v != Version {
		return "", errAt(disc+".v", "frozen at version 1")
	}
	if m.Since > v {
		return "", errAt(disc, "a message of version %d, not %d", m.Since, v)
	}
	base := append([]Field{{Name: c.Discriminator, Spec: &Spec{Type: "string", MinLen: 1}}}, c.Envelope...)
	return disc, theSchema.checkMessage(base, m, doc, disc, v)
}

func Decode(channel, name string, raw []byte) (any, error) {
	n, err := Validate(channel, name, raw)
	if err != nil {
		return nil, err
	}
	t, ok := registry[key{channel, n}]
	if !ok {
		return nil, errAt(n, "no Go type")
	}
	v := reflect.New(t)
	if len(raw) == 0 {
		return v.Interface(), nil
	}
	// Assigned one by one: the type itself refuses encoding/json (ErrUseDecode).
	doc, err := protocol.ParseStrictObject(raw)
	if err != nil {
		return nil, errAt(n, "%v", err)
	}
	if err := fill(v.Elem(), doc); err != nil {
		return nil, errAt(n, "%v", err)
	}
	return v.Interface(), nil
}

func fill(sv reflect.Value, doc map[string]json.RawMessage) error {
	t := sv.Type()
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		if f.Anonymous {
			if err := fill(sv.Field(i), doc); err != nil {
				return err
			}
			continue
		}
		name, _, _ := strings.Cut(f.Tag.Get("json"), ",")
		raw, ok := doc[name]
		if !ok {
			continue
		}
		if err := json.Unmarshal(raw, sv.Field(i).Addr().Interface()); err != nil {
			return fmt.Errorf("%s: %w", name, err)
		}
	}
	return nil
}

var ErrUseDecode = errors.New("wire: message types are decoded with wire.Decode, not encoding/json")

func (*Envelope) UnmarshalJSON([]byte) error      { return ErrUseDecode }
func (*FrameEnvelope) UnmarshalJSON([]byte) error { return ErrUseDecode }

func (*MachineLeaveChallengeRequest) UnmarshalJSON([]byte) error  { return ErrUseDecode }
func (*MachineLeaveChallengeResponse) UnmarshalJSON([]byte) error { return ErrUseDecode }
func (*MachineLeaveRequest) UnmarshalJSON([]byte) error           { return ErrUseDecode }

func (*EnrollmentStartRequest) UnmarshalJSON([]byte) error     { return ErrUseDecode }
func (*EnrollmentStartResponse) UnmarshalJSON([]byte) error    { return ErrUseDecode }
func (*EnrollmentReplyRequest) UnmarshalJSON([]byte) error     { return ErrUseDecode }
func (*EnrollmentConfirmRequest) UnmarshalJSON([]byte) error   { return ErrUseDecode }
func (*EnrollmentConfirmResponse) UnmarshalJSON([]byte) error  { return ErrUseDecode }
func (*LinkOpenRequest) UnmarshalJSON([]byte) error            { return ErrUseDecode }
func (*LinkClaimRequest) UnmarshalJSON([]byte) error           { return ErrUseDecode }
func (*LinkClaimResponse) UnmarshalJSON([]byte) error          { return ErrUseDecode }
func (*LinkHelloResponse) UnmarshalJSON([]byte) error          { return ErrUseDecode }
func (*LinkReplyRequest) UnmarshalJSON([]byte) error           { return ErrUseDecode }
func (*LinkReplyResponse) UnmarshalJSON([]byte) error          { return ErrUseDecode }
func (*ConnectionCreateRequest) UnmarshalJSON([]byte) error    { return ErrUseDecode }
func (*ConnectionCreateResponse) UnmarshalJSON([]byte) error   { return ErrUseDecode }
func (*OperationCreateRequest) UnmarshalJSON([]byte) error     { return ErrUseDecode }
func (*OperationCreateResponse) UnmarshalJSON([]byte) error    { return ErrUseDecode }
func (*SecretCreateRequest) UnmarshalJSON([]byte) error        { return ErrUseDecode }
func (*LockCreateRequest) UnmarshalJSON([]byte) error          { return ErrUseDecode }
func (*LockCreateResponse) UnmarshalJSON([]byte) error         { return ErrUseDecode }
func (*SecretCreateResponse) UnmarshalJSON([]byte) error       { return ErrUseDecode }
func (*MachineListResponse) UnmarshalJSON([]byte) error        { return ErrUseDecode }
func (*ResourceListResponse) UnmarshalJSON([]byte) error       { return ErrUseDecode }
func (*MeResponse) UnmarshalJSON([]byte) error                 { return ErrUseDecode }
func (*LogoutRequest) UnmarshalJSON([]byte) error              { return ErrUseDecode }
func (*LogoutAllRequest) UnmarshalJSON([]byte) error           { return ErrUseDecode }
func (*LogoutOthersRequest) UnmarshalJSON([]byte) error        { return ErrUseDecode }
func (*SessionTrustRequest) UnmarshalJSON([]byte) error        { return ErrUseDecode }
func (*SessionUntrustRequest) UnmarshalJSON([]byte) error      { return ErrUseDecode }
func (*IdentityDisconnectRequest) UnmarshalJSON([]byte) error  { return ErrUseDecode }
func (*NoticeAckRequest) UnmarshalJSON([]byte) error           { return ErrUseDecode }
func (*WorkspaceResponse) UnmarshalJSON([]byte) error          { return ErrUseDecode }
func (*WorkspacePutRequest) UnmarshalJSON([]byte) error        { return ErrUseDecode }
func (*WorkspacePutResponse) UnmarshalJSON([]byte) error       { return ErrUseDecode }
func (*WorkspaceConflict) UnmarshalJSON([]byte) error          { return ErrUseDecode }
func (*SealedResponse) UnmarshalJSON([]byte) error             { return ErrUseDecode }
func (*SealedPutRequest) UnmarshalJSON([]byte) error           { return ErrUseDecode }
func (*SealedPutResponse) UnmarshalJSON([]byte) error          { return ErrUseDecode }
func (*SealedConflict) UnmarshalJSON([]byte) error             { return ErrUseDecode }
func (*SessionListResponse) UnmarshalJSON([]byte) error        { return ErrUseDecode }
func (*RelayUsageResponse) UnmarshalJSON([]byte) error         { return ErrUseDecode }
func (*MachineRevokeRequest) UnmarshalJSON([]byte) error       { return ErrUseDecode }
func (*MachineRenameRequest) UnmarshalJSON([]byte) error       { return ErrUseDecode }
func (*MachineGrantRevokeRequest) UnmarshalJSON([]byte) error  { return ErrUseDecode }
func (*MachineCopySeenRequest) UnmarshalJSON([]byte) error     { return ErrUseDecode }
func (*Problem) UnmarshalJSON([]byte) error                    { return ErrUseDecode }
func (*ShareCreateRequest) UnmarshalJSON([]byte) error         { return ErrUseDecode }
func (*ShareCreateResponse) UnmarshalJSON([]byte) error        { return ErrUseDecode }
func (*ShareResponse) UnmarshalJSON([]byte) error              { return ErrUseDecode }
func (*ShareListResponse) UnmarshalJSON([]byte) error          { return ErrUseDecode }
func (*SharedListResponse) UnmarshalJSON([]byte) error         { return ErrUseDecode }
func (*ShareConfirmRequest) UnmarshalJSON([]byte) error        { return ErrUseDecode }
func (*ShareRevokeRequest) UnmarshalJSON([]byte) error         { return ErrUseDecode }
func (*ShareLeaveRequest) UnmarshalJSON([]byte) error          { return ErrUseDecode }
func (*ShareDismissRequest) UnmarshalJSON([]byte) error        { return ErrUseDecode }
func (*ShareRepinRequest) UnmarshalJSON([]byte) error          { return ErrUseDecode }
func (*InvitationRequest) UnmarshalJSON([]byte) error          { return ErrUseDecode }
func (*PresenceResponse) UnmarshalJSON([]byte) error           { return ErrUseDecode }
func (*ReportCreateRequest) UnmarshalJSON([]byte) error        { return ErrUseDecode }
func (*ReportCreateResponse) UnmarshalJSON([]byte) error       { return ErrUseDecode }
func (*TabCreateRequest) UnmarshalJSON([]byte) error           { return ErrUseDecode }
func (*TabCreateResponse) UnmarshalJSON([]byte) error          { return ErrUseDecode }
func (*TabCopyRequest) UnmarshalJSON([]byte) error             { return ErrUseDecode }
func (*TabResolveResponse) UnmarshalJSON([]byte) error         { return ErrUseDecode }
func (*TabNonceRequest) UnmarshalJSON([]byte) error            { return ErrUseDecode }
func (*TabNonceResponse) UnmarshalJSON([]byte) error           { return ErrUseDecode }
func (*TabSessionRequest) UnmarshalJSON([]byte) error          { return ErrUseDecode }
func (*TabTokenRequest) UnmarshalJSON([]byte) error            { return ErrUseDecode }
func (*TabTokenResponse) UnmarshalJSON([]byte) error           { return ErrUseDecode }
func (*TabMeResponse) UnmarshalJSON([]byte) error              { return ErrUseDecode }
func (*TabConnectionCreateRequest) UnmarshalJSON([]byte) error { return ErrUseDecode }
func (*TabRevokeRequest) UnmarshalJSON([]byte) error           { return ErrUseDecode }
func (*TerminalCreate) UnmarshalJSON([]byte) error             { return ErrUseDecode }
func (*TerminalStop) UnmarshalJSON([]byte) error               { return ErrUseDecode }
func (*AppCreate) UnmarshalJSON([]byte) error                  { return ErrUseDecode }
func (*AppDelete) UnmarshalJSON([]byte) error                  { return ErrUseDecode }
func (*TerminalRename) UnmarshalJSON([]byte) error             { return ErrUseDecode }
func (*AppRename) UnmarshalJSON([]byte) error                  { return ErrUseDecode }
func (*ShareGrant) UnmarshalJSON([]byte) error                 { return ErrUseDecode }
func (*AppDiscover) UnmarshalJSON([]byte) error                { return ErrUseDecode }
func (*MachineUpdate) UnmarshalJSON([]byte) error              { return ErrUseDecode }
func (*LockStart) UnmarshalJSON([]byte) error                  { return ErrUseDecode }
func (*TerminalsRestart) UnmarshalJSON([]byte) error           { return ErrUseDecode }
func (*ServiceCreate) UnmarshalJSON([]byte) error              { return ErrUseDecode }
func (*ServiceDelete) UnmarshalJSON([]byte) error              { return ErrUseDecode }
func (*ServiceRename) UnmarshalJSON([]byte) error              { return ErrUseDecode }
func (*LinkGrant) UnmarshalJSON([]byte) error                  { return ErrUseDecode }
func (*LinkRenew) UnmarshalJSON([]byte) error                  { return ErrUseDecode }
func (*LinkRevoke) UnmarshalJSON([]byte) error                 { return ErrUseDecode }
func (*LinkSet) UnmarshalJSON([]byte) error                    { return ErrUseDecode }
func (*LinkRemove) UnmarshalJSON([]byte) error                 { return ErrUseDecode }

const (
	ICEMid        = "0"
	ICEMLineIndex = 0
	// MaxICEPerCID is how many candidates, the empty one that ends them included, each side sends
	// for a connection, and again from each restart. The control plane passes on no more, so a
	// sender decides what is left out.
	MaxICEPerCID = 100
	// SignalBytes is the most one message of a connection's handshake from the engine may weigh for
	// the control plane not to count it towards the engine's message limit.
	SignalBytes = 1 << 10
)

// A sender cannot emit what a receiver would refuse.
func Encode(channel string, msg any) ([]byte, error) { return EncodeV(channel, Version, msg) }

func EncodeV(channel string, version int, msg any) ([]byte, error) {
	rv := reflect.ValueOf(msg)
	if rv.Kind() == reflect.Pointer {
		rv = rv.Elem()
	}
	name, ok := names[key{channel, rv.Type().Name()}]
	if !ok {
		return nil, fmt.Errorf("wire: %s is not a %s message", rv.Type().Name(), channel)
	}
	cp := reflect.New(rv.Type()).Elem()
	cp.Set(rv)
	switch e := cp.Addr().Interface().(type) {
	case envelopeSetter:
		e.setEnvelope(name)
	}
	if e, ok := cp.Addr().Interface().(versionSetter); ok && version != Version {
		if c, _ := theSchema.Channel(channel); c != nil {
			if m, _ := c.Message(name); m != nil && !m.Frozen {
				e.setVersion(version)
			}
		}
	}
	if c, _ := theSchema.Channel(channel); c.Discriminator == "" {
		if m, _ := c.Message(name); m.Empty {
			return []byte{}, nil
		}
	}
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	// Escaped, a character takes six bytes and a message passed on outgrows what its sender sent. Only an
	// HTTP body can be opened as a page.
	enc.SetEscapeHTML(channel == ChanHTTP)
	if err := enc.Encode(cp.Interface()); err != nil {
		return nil, err
	}
	b := bytes.TrimSuffix(out.Bytes(), []byte("\n"))
	vname := ""
	if channel == ChanHTTP {
		vname = name
	}
	if _, err := Validate(channel, vname, b); err != nil {
		return nil, err
	}
	return b, nil
}

func CheckVersion(msg any, negotiated int) error {
	rv := reflect.ValueOf(msg)
	if rv.Kind() == reflect.Pointer {
		rv = rv.Elem()
	}
	name, ok := names[key{ChanControl, rv.Type().Name()}]
	if !ok {
		return fmt.Errorf("wire: %s is not a control message", rv.Type().Name())
	}
	f := rv.FieldByName("Envelope")
	if !f.IsValid() {
		return fmt.Errorf("wire: %s has no envelope", name)
	}
	env, ok := f.Interface().(Envelope)
	if !ok {
		return fmt.Errorf("wire: %s has no envelope", name)
	}
	want := negotiated
	if m, _ := theSchema.channels[ChanControl].Message(name); m.Frozen || want == 0 {
		want = Version
	}
	if env.V != want {
		return errAt(name+".v", "version %d on a version %d session", env.V, want)
	}
	return nil
}

type envelopeSetter interface{ setEnvelope(name string) }

type versionSetter interface{ setVersion(v int) }

func (e *Envelope) setVersion(v int) { e.V = v }

func (e *Envelope) setEnvelope(name string)      { e.V, e.Type = Version, name }
func (e *FrameEnvelope) setEnvelope(name string) { e.V, e.T = Version, name }

func (d *TerminalCreate) setEnvelope(string)   { d.Kind = "terminal.create" }
func (d *TerminalStop) setEnvelope(string)     { d.Kind = "terminal.stop" }
func (d *AppCreate) setEnvelope(string)        { d.Kind = "app.create" }
func (d *AppDelete) setEnvelope(string)        { d.Kind = "app.delete" }
func (d *TerminalRename) setEnvelope(string)   { d.Kind = "terminal.rename" }
func (d *AppRename) setEnvelope(string)        { d.Kind = "app.rename" }
func (d *ShareGrant) setEnvelope(string)       { d.Kind = "share.grant" }
func (d *AppDiscover) setEnvelope(string)      { d.Kind = "app.discover" }
func (d *MachineUpdate) setEnvelope(string)    { d.Kind = "machine.update" }
func (d *LockStart) setEnvelope(string)        { d.Kind = "lock.start" }
func (d *TerminalsRestart) setEnvelope(string) { d.Kind = "terminals.restart" }
func (d *ServiceCreate) setEnvelope(string)    { d.Kind = "service.create" }
func (d *ServiceDelete) setEnvelope(string)    { d.Kind = "service.delete" }
func (d *ServiceRename) setEnvelope(string)    { d.Kind = "service.rename" }
func (d *LinkGrant) setEnvelope(string)        { d.Kind = "link.grant" }
func (d *LinkRenew) setEnvelope(string)        { d.Kind = "link.renew" }
func (d *LinkRevoke) setEnvelope(string)       { d.Kind = "link.revoke" }
func (d *LinkSet) setEnvelope(string)          { d.Kind = "link.set" }
func (d *LinkRemove) setEnvelope(string)       { d.Kind = "link.remove" }

// Title and status are fixed by code, so an unknown resource and a forbidden one
// get identical bytes.
func NewProblem(code string) (Problem, error) {
	p, ok := problems[code]
	if !ok {
		return Problem{}, fmt.Errorf("wire: unknown problem code %q", code)
	}
	return p, nil
}

var problems = map[string]Problem{}

func init() {
	for _, p := range []struct {
		code, title string
		status      int
	}{
		{"bad_request", "Bad request", 400},
		{"unauthenticated", "Sign-in required", 401},
		{"reauth_required", "Recent sign-in required", 401},
		{"forbidden_origin", "Origin not allowed", 403},
		{"not_found", "Not found", 404},
		{"conflict", "Conflict", 409},
		{"too_large", "Request too large", 413},
		{"rate_limited", "Too many requests", 429},
		{"unavailable", "Unavailable", 503},
		{"not_reported", "Not reported yet", 409},
		{"relay_exhausted", "Relay allowance used up", 403},
		{"internal", "Internal error", 500},
		{"authorization_pending", "Authorization pending", 400},
		{"slow_down", "Slow down", 400},
		{"expired_token", "Expired", 400},
		{"access_denied", "Denied", 400},
		{"user_mismatch", "Not this user", 403},
		{"alias_taken", "Name taken", 409},
		{"invitation_mismatch", "Invitation for someone else", 403},
		{"limit_reached", "Limit reached", 429},
		{"engine_outdated", "Engine update needed", 409},
		{"machine_locked", "Lock is on", 409},
		// Distinct from the uniform not_found so the shell clears its partition only for
		// a key truly unknown.
		{"unknown_key", "Unknown key", 404},
	} {
		problems[p.code] = Problem{Type: "about:blank", Title: p.title, Status: p.status, Code: p.code}
	}
}
