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

package signing

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol"
)

// ConnectionRequest is what a browser may choose about a connection
// permit: which of the machine's resources, the action, its certificate
// and the transport. Everything else comes from the decision.
type ConnectionRequest struct {
	Resource  string
	Action    protocol.Action // terminal.attach or app.open
	BrowserFP protocol.Fingerprint
	Transport protocol.Transport // "" means auto
}

// OperationRequest is what a browser may choose about an operation permit:
// the resource, the action, the idempotency key and the exact request bytes
// the engine will receive (ADR-0002 §8.2).
type OperationRequest struct {
	Resource string
	Action   protocol.Action // terminal.create, terminal.stop, terminal.rename, app.create, app.delete, app.rename, app.discover
	OpKey    string
	Request  []byte
}

// Issued is a minted permit and the ids the CP tracks it by.
type Issued struct {
	Permit    string
	PermitID  string // jti
	CID       string // connection permits only
	ExpiresAt time.Time
}

// ErrNotAllowed means the decision does not cover the permit asked for.
var ErrNotAllowed = errors.New("signing: decision does not allow this permit")

var (
	connActions = map[protocol.Action]bool{protocol.ActTerminalAttach: true, protocol.ActAppOpen: true}
	opActions   = map[protocol.Action]bool{
		protocol.ActTerminalCreate: true, protocol.ActTerminalStop: true, protocol.ActTerminalRename: true,
		protocol.ActAppCreate: true, protocol.ActAppDelete: true, protocol.ActAppRename: true,
		// The owner's app discovery (ADR-0004 §4.4): it grants nothing,
		// and is minted under the same decision as app.create
		// (MachineOperate).
		protocol.ActAppDiscover: true,
		// The owner's confirmation of a share (ADR-0010 §6.2): minted by
		// the control plane itself after a fresh re-authentication (the
		// confirm's, or the email invitation's whose acceptance gives
		// access under the session that made it, §18), never from a
		// document a page sent (live.grantShare).
		protocol.ActShareGrant: true,
	}
)

// common builds the shared claims from the decision and the principal. The
// principal must come from authentication, the decision must have been made
// for it, and its session must still be live now.
func (s *FileSigner) common(ctx context.Context, p auth.Principal, t authz.Target, a authz.Action, now time.Time) (protocol.PermitClaims, error) {
	m := t.Machine
	switch {
	case !p.Authenticated(), !t.Allows(a), !t.For(p), m == nil:
		return protocol.PermitClaims{}, ErrNotAllowed
	case m.Status != "active", m.TenantID != t.Tenant.ID, p.Tenant.ID != t.Tenant.ID:
		return protocol.PermitClaims{}, ErrNotAllowed
	}
	sess, err := s.keys.LiveSessionBySID(ctx, p.Session.SID, now)
	if err != nil || sess.UserID != p.User.ID {
		return protocol.PermitClaims{}, ErrNotAllowed
	}
	return protocol.PermitClaims{
		Audience:    protocol.AudiencePrefix + m.ID,
		Subject:     p.User.ID,
		Tenant:      t.Tenant.ID,
		PermitID:    token.RandomID16(),
		PolicyEpoch: m.PolicyEpoch,
		KeyVersion:  m.KeyVersion,
		Version:     protocol.PermitVersion,
	}, nil
}

// IssueConnection implements Service.
func (s *FileSigner) IssueConnection(ctx context.Context, p auth.Principal, t authz.Target, req ConnectionRequest, now time.Time) (Issued, error) {
	c, err := s.common(ctx, p, t, authz.MachineConnect, now)
	if err != nil {
		return Issued{}, err
	}
	if !connActions[req.Action] || p.Session.SID == "" {
		return Issued{}, ErrNotAllowed
	}
	trn := req.Transport
	if trn == "" {
		trn = protocol.TransportAuto
	}
	c.Resource, c.Action = req.Resource, req.Action
	cc := protocol.ConnectionClaims{
		PermitClaims: c, SessionID: p.Session.SID, CID: token.RandomID16(), Transport: trn,
		Confirmation: protocol.Confirmation{X5tS256: req.BrowserFP.X5tS256()},
	}
	permit, err := s.signConnection(cc, now)
	if err != nil {
		return Issued{}, fmt.Errorf("signing: %w", err)
	}
	return Issued{Permit: permit, PermitID: c.PermitID, CID: cc.CID,
		ExpiresAt: now.Add(protocol.ConnPermitLifetime)}, nil
}

// IssueGuestConnection implements Service: a guest permit (ADR-0010
// §6.2), pv 2, for a ShareConnect decision. sub and sid are the grantee's,
// ten is the machine's tenant (the owner's), grt the share, and act one of
// the share's role's actions on exactly the share's resource. Every other
// claim follows the owner's permit.
func (s *FileSigner) IssueGuestConnection(ctx context.Context, p auth.Principal, t authz.Target, req ConnectionRequest, now time.Time) (Issued, error) {
	m, sh := t.Machine, t.Share
	switch {
	case !p.Authenticated(), !t.Allows(authz.ShareConnect), !t.For(p), m == nil, sh == nil, p.Session.SID == "":
		return Issued{}, ErrNotAllowed
	case m.Status != "active", m.TenantID != t.Tenant.ID, sh.TenantID != t.Tenant.ID, sh.MachineID != m.ID:
		return Issued{}, ErrNotAllowed
	case sh.GranteeUserID != p.User.ID, sh.OwnerUserID == p.User.ID, string(sh.State) != "active",
		sh.NotAfter == nil, !now.Before(*sh.NotAfter):
		return Issued{}, ErrNotAllowed
	case req.Resource != sh.ResourceID, !protocol.RoleAllows(sh.Role, req.Action):
		return Issued{}, ErrNotAllowed
	case req.Action != protocol.ActTerminalView && req.Action != protocol.ActTerminalAttach &&
		req.Action != protocol.ActAppOpen:
		// app.open is Can use's (ADR-0013): RoleAllows ties it to
		// app.user, which the store keeps to app shares.
		return Issued{}, ErrNotAllowed
	}
	sess, err := s.keys.LiveSessionBySID(ctx, p.Session.SID, now)
	if err != nil || sess.UserID != p.User.ID {
		return Issued{}, ErrNotAllowed
	}
	trn := req.Transport
	if trn == "" {
		trn = protocol.TransportAuto
	}
	c := protocol.PermitClaims{
		Audience:    protocol.AudiencePrefix + m.ID,
		Subject:     p.User.ID,
		Tenant:      t.Tenant.ID,
		PermitID:    token.RandomID16(),
		PolicyEpoch: m.PolicyEpoch,
		KeyVersion:  m.KeyVersion,
		Version:     protocol.PermitVersionGuest,
		Resource:    req.Resource,
		Action:      req.Action,
	}
	cc := protocol.ConnectionClaims{
		PermitClaims: c, SessionID: p.Session.SID, CID: token.RandomID16(), Transport: trn, Grant: sh.ID,
		Confirmation: protocol.Confirmation{X5tS256: req.BrowserFP.X5tS256()},
	}
	permit, err := s.signConnection(cc, now)
	if err != nil {
		return Issued{}, fmt.Errorf("signing: %w", err)
	}
	return Issued{Permit: permit, PermitID: c.PermitID, CID: cc.CID,
		ExpiresAt: now.Add(protocol.ConnPermitLifetime)}, nil
}

// IssueOperation implements Service.
func (s *FileSigner) IssueOperation(ctx context.Context, p auth.Principal, t authz.Target, req OperationRequest, now time.Time) (Issued, error) {
	c, err := s.common(ctx, p, t, authz.MachineOperate, now)
	if err != nil {
		return Issued{}, err
	}
	if !opActions[req.Action] || len(req.Request) == 0 || len(req.Request) > protocol.MaxOperationRequestBytes {
		return Issued{}, ErrNotAllowed
	}
	// *.create and app.discover target this machine (§8.2); protocol
	// checks the rest of the grammar.
	if (req.Action == protocol.ActTerminalCreate || req.Action == protocol.ActAppCreate ||
		req.Action == protocol.ActAppDiscover) && req.Resource != t.Machine.ID {
		return Issued{}, ErrNotAllowed
	}
	rqh := protocol.RequestHash(req.Request)
	c.Resource, c.Action = req.Resource, req.Action
	permit, err := s.signOperation(protocol.OperationClaims{
		PermitClaims: c, OpKey: req.OpKey, RequestHash: protocol.EncodeBase64URL(rqh[:]),
	}, now)
	if err != nil {
		return Issued{}, fmt.Errorf("signing: %w", err)
	}
	return Issued{Permit: permit, PermitID: c.PermitID, ExpiresAt: now.Add(protocol.OpPermitLifetime)}, nil
}
