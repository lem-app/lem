// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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

// All a browser may choose; everything else comes from the decision.
type ConnectionRequest struct {
	Resource  string
	Action    protocol.Action
	BrowserFP protocol.Fingerprint
	Transport protocol.Transport // "" means auto
}

type MachineConnectionRequest struct {
	Service   string
	Grant     string
	FP        protocol.Fingerprint
	Transport protocol.Transport
}

type OperationRequest struct {
	Resource string
	Action   protocol.Action
	OpKey    string
	Request  []byte
	// A browser's request for its machine's secret: the permit binds its one-time key, which is
	// all of the request there is.
	SecretKey []byte
	// Set, the permit is for a lock.request, whose bytes it binds.
	Lock []byte
}

type Issued struct {
	Permit    string
	PermitID  string // jti
	CID       string
	ExpiresAt time.Time
}

var ErrNotAllowed = errors.New("signing: decision does not allow this permit")

var (
	connActions = map[protocol.Action]bool{protocol.ActTerminalAttach: true, protocol.ActAppOpen: true, protocol.ActSessionsList: true}
	opActions   = map[protocol.Action]bool{
		// Every operation a browser asks: the permit relays sealed bytes to the machine, which
		// opens them only under this permit.
		protocol.ActMachineOperate: true,
		// The same, asked only by a handler that saw a recent sign-in.
		protocol.ActMachineOperateRecent: true,
		// Only for an engine below the sealed version, which reads machine.update in the clear.
		protocol.ActMachineUpdate: true,
		// Minted by the control plane itself after a fresh re-authentication, never from a document a page sent.
		protocol.ActShareGrant: true,
	}
)

// The principal must come from authentication, the decision must have been made for it,
// and its session must still be live.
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

func (s *FileSigner) IssueConnection(ctx context.Context, p auth.Principal, t authz.Target, req ConnectionRequest, now time.Time) (Issued, error) {
	c, err := s.common(ctx, p, t, authz.MachineConnect, now)
	if err != nil {
		return Issued{}, err
	}
	if !connActions[req.Action] || p.Session.SID == "" {
		return Issued{}, ErrNotAllowed
	}
	// The list is the machine's own, and nothing else is opened on a machine as a whole.
	if (req.Action == protocol.ActSessionsList) != (req.Resource == t.Machine.ID) {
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
		// app.open is Can use's: RoleAllows ties it to app.user, which the store keeps to app shares.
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

// No sign-in stands behind a machine, so the permit names none: it names the machine, and is for
// nothing but a service.
func (s *FileSigner) IssueMachineConnection(t authz.Target, req MachineConnectionRequest, now time.Time) (Issued, error) {
	m, from := t.Machine, t.Requester
	switch {
	case !t.Allows(authz.MachineReach), m == nil, from == nil:
		return Issued{}, ErrNotAllowed
	case m.Status != "active", from.Status != "active", m.TenantID != t.Tenant.ID, from.TenantID != t.Tenant.ID, m.ID == from.ID:
		return Issued{}, ErrNotAllowed
	}
	cc := protocol.ConnectionClaims{
		PermitClaims: protocol.PermitClaims{
			Audience:    protocol.AudiencePrefix + m.ID,
			Subject:     m.OwnerUserID,
			Tenant:      t.Tenant.ID,
			PermitID:    token.RandomID16(),
			PolicyEpoch: m.PolicyEpoch,
			KeyVersion:  m.KeyVersion,
			Version:     protocol.PermitVersionMachine,
			Resource:    req.Service,
			Action:      protocol.ActServiceConnect,
		},
		CID: token.RandomID16(), Transport: req.Transport, Grant: req.Grant,
		Confirmation:     protocol.Confirmation{X5tS256: req.FP.X5tS256()},
		RequesterMachine: from.ID, RequesterKeyVersion: from.KeyVersion,
	}
	permit, err := s.signConnection(cc, now)
	if err != nil {
		return Issued{}, fmt.Errorf("signing: %w", err)
	}
	return Issued{Permit: permit, PermitID: cc.PermitID, CID: cc.CID,
		ExpiresAt: now.Add(protocol.ConnPermitLifetime)}, nil
}

func (s *FileSigner) IssueOperation(ctx context.Context, p auth.Principal, t authz.Target, req OperationRequest, now time.Time) (Issued, error) {
	c, err := s.common(ctx, p, t, authz.MachineOperate, now)
	if err != nil {
		return Issued{}, err
	}
	var rqh [32]byte
	operate := req.Action == protocol.ActMachineOperate
	switch {
	case req.SecretKey != nil:
		if req.Request != nil || req.Lock != nil || len(req.SecretKey) != protocol.SecretKeyLen || !operate {
			return Issued{}, ErrNotAllowed
		}
		rqh = protocol.SecretRequestHash(req.SecretKey)
	case req.Lock != nil:
		if _, err := protocol.ParseLockRequest(req.Lock); err != nil || req.Request != nil || !operate {
			return Issued{}, ErrNotAllowed
		}
		rqh = protocol.LockRequestHash(req.Lock)
	default:
		if len(req.Request) == 0 || len(req.Request) > protocol.MaxOperationRequestBytes || !opActions[req.Action] {
			return Issued{}, ErrNotAllowed
		}
		rqh = protocol.RequestHash(req.Request)
	}
	if req.Action != protocol.ActShareGrant && req.Resource != t.Machine.ID {
		return Issued{}, ErrNotAllowed
	}
	c.Resource, c.Action = req.Resource, req.Action
	permit, err := s.signOperation(protocol.OperationClaims{
		PermitClaims: c, OpKey: req.OpKey, RequestHash: protocol.EncodeBase64URL(rqh[:]),
	}, now)
	if err != nil {
		return Issued{}, fmt.Errorf("signing: %w", err)
	}
	return Issued{Permit: permit, PermitID: c.PermitID, ExpiresAt: now.Add(protocol.OpPermitLifetime)}, nil
}
