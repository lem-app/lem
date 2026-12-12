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

// Package wire is the message contract between the control plane, the host
// engine, the dashboard and the resource frames: Go types with explicit
// JSON encodings, strict decoders and size caps for every message that
// crosses a boundary under ADR-0002, ADR-0003 and ADR-0004. The contract
// itself is schema.json; docs/protocol/messages.md is generated from it.
//
// Decoding is strict everywhere: one JSON object, valid UTF-8, at most four
// levels deep, no member duplicated even under ASCII case folding, no
// unknown member, no unknown message type, canonical non-negative integers,
// and every value within its caps. It has no network code.
package wire

import (
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strconv"
	"strings"

	"github.com/lem-app/lem/internal/protocol"
)

// Channel names.
const (
	ChanControl   = "control"
	ChanSignaling = "signaling"
	ChanHTTP      = "http"
	ChanFrame     = "frame"
	ChanOperation = "operation"
)

// Version is the first version of every enveloped channel, and the only
// one of the signaling and frame channels: a message with a v the channel
// does not define is refused (control: close 4002).
const Version = 1

// The control channel's versions (catalogue, "Versions and upgrades"):
// hello lists those the engine speaks, hello_ack names the one chosen, and
// after it both ends send only that version's types and members, with v
// equal to it. auth.*, hello and hello_ack are frozen at 1.
const (
	// VersionSharing adds sharing between Lem users (ADR-0010 §6.2): the
	// share.grant operation, policy.revoke grants, the inventory's grants
	// and attached_by, and guest permits (pv 2, terminal.view).
	VersionSharing = 2
	// VersionDiscovery adds app discovery (ADR-0004 §4.4): the
	// app.discover operation and operation.result sealed, its answer
	// sealed to a key the dashboard made, which the CP relays without
	// reading. Versions are cumulative: a session at 3 has sharing's too.
	VersionDiscovery = 3
	// VersionAppSharing adds sharing apps between Lem users (ADR-0013
	// §10.1): share.grant on an app (app.user) and its repin, the
	// inventory's held grants and app presence (attached_by mode use), and
	// app guest permits. Engines at 2 and 3 accept an app grant without the
	// controls sharing an app needs (ADR-0013 §3 F1), so the CP sends app
	// grants and mints app guest permits only on a session at 4, and an
	// engine refuses both on any other.
	VersionAppSharing = 4
	// VersionRestart adds the ICE restart (ADR-0017): connection.restart,
	// which restarts an established connection's ICE with fresh servers,
	// and connection.disconnected, the host's word that its ICE went
	// disconnected. Versions are cumulative, so the CP offers it only where
	// it offers sharing's (ADR-0017 §8).
	VersionRestart = 5
	// MaxVersion is the newest control-channel version this code defines.
	MaxVersion = VersionRestart
)

// Values of the app-sharing members (VersionAppSharing).
const (
	// HeldListenerChanged is a grant's held, in inventory.snapshot and
	// share_item: a program other than the one pinned for guests serves
	// the app's port, and the guests' requests are refused.
	HeldListenerChanged = "listener_changed"
	// ModeUse is an app connection's mode in attached_by and presence.
	ModeUse = "use"
	// AppChangedText is the fixed body of the 502 a guest's HTTP request
	// gets while its grant is held, and the message of the reset a guest's
	// WebSocket SYN gets then (catalogue, "Sharing apps").
	AppChangedText = "app changed"
)

// Close codes of the control channel (ADR-0004 §9, ADR-0002 App. B). The
// signaling channel has its own four (Signaling* below, and its table in
// the catalogue): the same numbers with their own meanings, its 4003 in
// particular being another user than the session's, not CloseVersion.
const (
	CloseReauth     = 4000 // session ended by the CP (24 h, anchor change); authenticate again
	CloseAuthFailed = 4001 // any authentication failure, unknown machine included
	CloseProtocol   = 4002 // oversize, malformed, unknown type or member, other v
	CloseVersion    = 4003 // no common version: the engine retries on its normal backoff, never resetting it
	CloseSuperseded = 4009 // a newer session of the same machine
	CloseRevoked    = 4010 // the machine is revoked: stop retrying
)

// Close codes of the signaling channel (catalogue, "Signaling close codes").
const (
	SignalingReconnect    = 4000 // the CP is restarting, or the socket fell behind
	SignalingSessionEnded = 4001 // sign-out, expiry, revocation: sign in again
	SignalingProtocol     = 4002 // a contract violation or the message rate, or an upgrade naming no user
	SignalingUserMismatch = 4003 // the upgrade named another user than the session's
)

type key struct{ channel, name string }

// registry maps every schema message to its Go type.
var registry = map[key]reflect.Type{}
var names = map[key]string{} // channel + Go type name -> message name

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
		{"policy.revoke", PolicyRevoke{}}, {"lease.extend", LeaseExtend{}},
		{"connection.request", ConnectionRequest{}}, {"connection.offer", ConnectionOffer{}},
		{"connection.answer", ConnectionAnswer{}}, {"connection.ice", ConnectionICE{}},
		{"connection.error", EngineConnectionError{}}, {"connection.established", ConnectionEstablished{}},
		{"connection.closed", ConnectionClosed{}}, {"disconnect", Disconnect{}},
		{"connection.restart", ConnectionRestart{}}, {"connection.disconnected", ConnectionDisconnected{}},
	} {
		reg(ChanControl, r.name, r.v)
	}
	for _, r := range []struct {
		name string
		v    any
	}{
		{"connection.open", ConnectionOpen{}}, {"connection.offer", ConnectionOffer{}},
		{"connection.answer", ConnectionAnswer{}}, {"connection.ice", ConnectionICE{}},
		{"connection.error", BrowserConnectionError{}}, {"connection.established", ConnectionEstablished{}},
		{"connection.closed", ConnectionClosed{}}, {"connection.client_error", ConnectionClientError{}},
		{"operation.result", BrowserOperationResult{}}, {"heartbeat", Heartbeat{}},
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
		{"enrollment.exchange.request", EnrollmentExchangeRequest{}}, {"enrollment.exchange.response", EnrollmentExchangeResponse{}},
		{"enrollment.confirm.request", EnrollmentConfirmRequest{}}, {"enrollment.confirm.response", EnrollmentConfirmResponse{}},
		{"enrollment.lookup.request", EnrollmentLookupRequest{}}, {"enrollment.lookup.response", EnrollmentLookupResponse{}},
		{"enrollment.approve.request", EnrollmentApproveRequest{}},
		{"connection.create.request", ConnectionCreateRequest{}}, {"connection.create.response", ConnectionCreateResponse{}},
		{"operation.create.request", OperationCreateRequest{}}, {"operation.create.response", OperationCreateResponse{}},
		{"machine.list.response", MachineListResponse{}}, {"resource.list.response", ResourceListResponse{}},
		{"me.response", MeResponse{}},
		{"auth.logout.request", LogoutRequest{}}, {"machine.revoke.request", MachineRevokeRequest{}}, {"problem", Problem{}},
		{"machine.rename.request", MachineRenameRequest{}},
		{"auth.logout_all.request", LogoutAllRequest{}}, {"session.list.response", SessionListResponse{}},
		{"relay.usage.response", RelayUsageResponse{}}, {"notice.ack.request", NoticeAckRequest{}},
		{"workspace.response", WorkspaceResponse{}}, {"workspace.put.request", WorkspacePutRequest{}},
		{"workspace.put.response", WorkspacePutResponse{}}, {"workspace.conflict", WorkspaceConflict{}},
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
		{"clear_failed", FrameClearFailed{}}, {"copy", FrameCopy{}}, {"focus", FrameFocus{}}, {"copy_ask", FrameCopyAsk{}},
		{"keys", FrameKeys{}}, {"focus_out", FrameFocusOut{}}, {"copy_supported", FrameCopySupported{}}, {"view_size", FrameViewSize{}}, {"stream_end", FrameStreamEnd{}},
		{"content", FrameContent{}}, {"title", FrameTitle{}}, {"bell", FrameBell{}}, {"status", FrameStatus{}},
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
		{"share.grant", ShareGrant{}},
	} {
		reg(ChanOperation, r.name, r.v)
	}
}

// Validate checks raw against the contract and returns the message name.
// For the http channel the caller names the body it expects (name); for
// enveloped channels the discriminator names it and name must be "".
func Validate(channel, name string, raw []byte) (string, error) {
	return validateAt(channel, name, raw, 0)
}

// ValidateOperationAt validates an operation document at version, the
// control version of the session that carries it (operation.request), and
// returns its kind. An operation document has no v of its own: Validate
// checks it at MaxVersion, so it answers only whether some version accepts
// it. ValidateOperationAt also refuses what that session's version does
// not define: share.grant below VersionSharing, app.discover below
// VersionDiscovery, and an app share.grant (or its repin) below
// VersionAppSharing. The CP checks a document with it before it sends one
// (EncodeOperationAt), and the engine when it receives one.
func ValidateOperationAt(raw []byte, version int) (string, error) {
	if version < Version || version > MaxVersion {
		return "", errAt(ChanOperation, "no control version %d", version)
	}
	return validateAt(ChanOperation, "", raw, version)
}

// DecodeOperationAt is Decode for an operation document carried on a
// session of version (ValidateOperationAt).
func DecodeOperationAt(raw []byte, version int) (any, error) {
	if _, err := ValidateOperationAt(raw, version); err != nil {
		return nil, err
	}
	return Decode(ChanOperation, "", raw)
}

// EncodeOperationAt is Encode for an operation document that a session of
// version will carry: a document that version does not define is refused,
// so the CP cannot build an app share.grant for an engine below
// VersionAppSharing (ADR-0013 §3 F1).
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

// validateAt is Validate; at, when not 0, is the version an operation
// document is checked at.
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
	// v, if well-formed, gates the members of later versions; the envelope's
	// own spec refuses a v the channel does not define. A frozen message is
	// always version 1.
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

// Decode validates raw and decodes it into the message's Go type, returned
// as a pointer (for example *AuthChallenge). See Validate for name.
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
	// The message has passed the strict reader and the schema, so its
	// members are exactly the type's, by exact name. They are assigned one
	// by one: the type itself refuses encoding/json (ErrUseDecode).
	doc, err := protocol.ParseStrictObject(raw)
	if err != nil {
		return nil, errAt(n, "%v", err)
	}
	if err := fill(v.Elem(), doc); err != nil {
		return nil, errAt(n, "%v", err)
	}
	return v.Interface(), nil
}

// fill sets the exported fields of struct value sv from members by their
// json names, descending into embedded structs (the envelope).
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

// ErrUseDecode is what encoding/json gets from every message type.
var ErrUseDecode = errors.New("wire: message types are decoded with wire.Decode, not encoding/json")

func (*Envelope) UnmarshalJSON([]byte) error      { return ErrUseDecode }
func (*FrameEnvelope) UnmarshalJSON([]byte) error { return ErrUseDecode }

func (*EnrollmentStartRequest) UnmarshalJSON([]byte) error     { return ErrUseDecode }
func (*EnrollmentStartResponse) UnmarshalJSON([]byte) error    { return ErrUseDecode }
func (*EnrollmentExchangeRequest) UnmarshalJSON([]byte) error  { return ErrUseDecode }
func (*EnrollmentExchangeResponse) UnmarshalJSON([]byte) error { return ErrUseDecode }
func (*EnrollmentConfirmRequest) UnmarshalJSON([]byte) error   { return ErrUseDecode }
func (*EnrollmentConfirmResponse) UnmarshalJSON([]byte) error  { return ErrUseDecode }
func (*EnrollmentLookupRequest) UnmarshalJSON([]byte) error    { return ErrUseDecode }
func (*EnrollmentLookupResponse) UnmarshalJSON([]byte) error   { return ErrUseDecode }
func (*EnrollmentApproveRequest) UnmarshalJSON([]byte) error   { return ErrUseDecode }
func (*ConnectionCreateRequest) UnmarshalJSON([]byte) error    { return ErrUseDecode }
func (*ConnectionCreateResponse) UnmarshalJSON([]byte) error   { return ErrUseDecode }
func (*OperationCreateRequest) UnmarshalJSON([]byte) error     { return ErrUseDecode }
func (*OperationCreateResponse) UnmarshalJSON([]byte) error    { return ErrUseDecode }
func (*MachineListResponse) UnmarshalJSON([]byte) error        { return ErrUseDecode }
func (*ResourceListResponse) UnmarshalJSON([]byte) error       { return ErrUseDecode }
func (*MeResponse) UnmarshalJSON([]byte) error                 { return ErrUseDecode }
func (*LogoutRequest) UnmarshalJSON([]byte) error              { return ErrUseDecode }
func (*LogoutAllRequest) UnmarshalJSON([]byte) error           { return ErrUseDecode }
func (*NoticeAckRequest) UnmarshalJSON([]byte) error           { return ErrUseDecode }
func (*WorkspaceResponse) UnmarshalJSON([]byte) error          { return ErrUseDecode }
func (*WorkspacePutRequest) UnmarshalJSON([]byte) error        { return ErrUseDecode }
func (*WorkspacePutResponse) UnmarshalJSON([]byte) error       { return ErrUseDecode }
func (*WorkspaceConflict) UnmarshalJSON([]byte) error          { return ErrUseDecode }
func (*SessionListResponse) UnmarshalJSON([]byte) error        { return ErrUseDecode }
func (*RelayUsageResponse) UnmarshalJSON([]byte) error         { return ErrUseDecode }
func (*MachineRevokeRequest) UnmarshalJSON([]byte) error       { return ErrUseDecode }
func (*MachineRenameRequest) UnmarshalJSON([]byte) error       { return ErrUseDecode }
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

// The ICE rule of the contract: every candidate belongs to the single data
// m-line of the offer (BUNDLE, one data channel section).
const (
	ICEMid        = "0"
	ICEMLineIndex = 0
)

// Encode fills the envelope (v and the discriminator) of msg, a message
// value or pointer of a registered type, marshals it and validates the
// result: a sender cannot emit what a receiver would refuse. v is Version;
// EncodeV sends another of the control channel's.
func Encode(channel string, msg any) ([]byte, error) { return EncodeV(channel, Version, msg) }

// EncodeV is Encode with envelope v set to version: the version a control
// session negotiated, for every message after hello_ack. A frozen message
// is always sent as version 1.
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
	b, err := json.Marshal(cp.Interface())
	if err != nil {
		return nil, err
	}
	vname := ""
	if channel == ChanHTTP {
		vname = name
	}
	if _, err := Validate(channel, vname, b); err != nil {
		return nil, err
	}
	return b, nil
}

// CheckVersion checks the v of a decoded control-channel message against
// its session: a frozen message (auth.*, hello, hello_ack) and every
// message before hello_ack are version 1; after hello_ack, every other
// message is the negotiated version (0 means not negotiated yet). Validate
// only knows the versions the channel defines; this knows the session's,
// and anything else is a protocol violation (4002).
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

func (d *TerminalCreate) setEnvelope(string) { d.Kind = "terminal.create" }
func (d *TerminalStop) setEnvelope(string)   { d.Kind = "terminal.stop" }
func (d *AppCreate) setEnvelope(string)      { d.Kind = "app.create" }
func (d *AppDelete) setEnvelope(string)      { d.Kind = "app.delete" }
func (d *TerminalRename) setEnvelope(string) { d.Kind = "terminal.rename" }
func (d *AppRename) setEnvelope(string)      { d.Kind = "app.rename" }
func (d *ShareGrant) setEnvelope(string)     { d.Kind = "share.grant" }
func (d *AppDiscover) setEnvelope(string)    { d.Kind = "app.discover" }

// NewProblem returns the problem body for a code. Title and status are
// fixed by code, so an unknown resource and one the caller may not see get
// identical bytes (ADR-0002 §4): there is no "forbidden" for resources.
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
		{"unavailable", "Unavailable", 503},                 // an outage: retry later
		{"not_reported", "Not reported yet", 409},           // the machine has sent no inventory yet
		{"relay_exhausted", "Relay allowance used up", 403}, // ADR-0006 Appendix C.7
		{"internal", "Internal error", 500},                 // a bug: retrying will not help
		{"authorization_pending", "Authorization pending", 400},
		{"slow_down", "Slow down", 400},
		{"expired_token", "Expired", 400},
		{"access_denied", "Denied", 400},
		{"user_mismatch", "Not this user", 403}, // a dashboard request (Lem-User, or a body's user_id) for another user than the session's
		{"alias_taken", "Name taken", 409},      // another of the tenant's active machines has that alias
		// Sharing (ADR-0010): an invitation for another address, or the
		// user's own; past one of the owner's limits (ADR-0011 §10.1); a
		// machine whose engine does not speak sharing's control version.
		{"invitation_mismatch", "Invitation for someone else", 403},
		{"limit_reached", "Limit reached", 429},
		{"engine_outdated", "Engine update needed", 409},
		// Own tabs (ADR-0014 §8): a t host's token route, for a key no tab
		// session at that host holds, distinct from the uniform not_found
		// (own tabs switched off, a signature that does not verify), so the
		// shell clears its partition only for a key truly unknown.
		{"unknown_key", "Unknown key", 404},
	} {
		problems[p.code] = Problem{Type: "about:blank", Title: p.title, Status: p.status, Code: p.code}
	}
}
