// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"os"

	"github.com/lem-app/lem/internal/engine/resources/internal/loopback"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Sealed to reply_key, so the control plane relaying operation.result cannot read it. Nothing is
// kept, and the journal never records the list.
func (m *Manager) appDiscover(ctx context.Context, g protocol.Grant, req protocol.OperationRequest, version int) Outcome {
	fail := func(e *resource.Error) Outcome {
		m.journalDiscover(g, req, e)
		return Outcome{Key: req.Key, State: resource.OpFailed, Error: e}
	}
	_, err := m.admitResource(req.Target, resource.KindMachine)
	m.logAdmission(g, protocol.ActAppDiscover, req.Target, err)
	if err != nil {
		return fail(resource.AsError(err))
	}
	m.opMu.Lock()
	ready := m.appsReady
	m.opMu.Unlock()
	if !ready {
		return fail(resource.Errorf(resource.ErrUnavailable, "engine is reconciling", ""))
	}
	a, aerr := m.decodeArgs(resource.OpAppDiscover, req, version)
	if aerr != nil {
		return fail(aerr)
	}
	// The key is checked before anything is read or fetched.
	replyKey, err := protocol.DecodeBase64URL(a.ad.ReplyKey)
	if err == nil {
		err = protocol.CheckReplyKey(replyKey)
	}
	if err != nil {
		return fail(resource.Errorf(resource.ErrInvalidArgument, "reply_key is not a P-256 key", ""))
	}
	self := m.cfg.selfPID
	if self == 0 {
		self = os.Getpid()
	}
	scan := m.cfg.discover
	if scan == nil {
		scan = loopback.Discover
	}
	found, truncated, err := scan(ctx, loopback.DiscoverRequest{
		EngineUID: m.cfg.EngineUID, ProcRoot: m.cfg.ProcRoot, SelfPID: self, Skip: appPorts(m.cfg.Store.Snapshot()),
		Titles: true,
	})
	if err != nil {
		// Refuse rather than answer from a partial view.
		return fail(resource.Errorf(resource.ErrInternal, "listener check failed", err.Error()))
	}
	d := wire.AppDiscovery{V: 1, Listeners: make([]wire.DiscoveredListener, 0, len(found)), Truncated: truncated}
	for _, f := range found {
		d.Listeners = append(d.Listeners, wire.DiscoveredListener{Port: int(f.Port), Addr: f.Addr.String(),
			Foreign: f.Foreign, UID: f.UID, User: f.User, Process: f.Process, Title: f.Title})
	}
	pt, err := wire.EncodeAppDiscovery(d)
	if err != nil {
		return fail(resource.Errorf(resource.ErrInternal, "discovery answer refused", err.Error()))
	}
	sealed, err := protocol.SealDiscovery(replyKey, req.Key, pt)
	if err != nil {
		return fail(resource.Errorf(resource.ErrInvalidArgument, "reply_key is not a P-256 key", err.Error()))
	}
	m.journalDiscover(g, req, nil)
	return Outcome{Key: req.Key, State: resource.OpSucceeded, Sealed: protocol.EncodeBase64URL(sealed)}
}

func appPorts(st *state.State) map[uint16]bool {
	ports := map[uint16]bool{}
	if st == nil {
		return ports
	}
	for _, r := range st.Resources {
		if r.App != nil {
			ports[r.App.Spec.Upstream.Addr.Port()] = true
		}
	}
	return ports
}

func (m *Manager) journalDiscover(g protocol.Grant, req protocol.OperationRequest, e *resource.Error) {
	m.journalOutcome(g, req, resource.OpAppDiscover, e)
}

func (m *Manager) journalOutcome(g protocol.Grant, req protocol.OperationRequest, kind resource.OpKind, e *resource.Error) {
	ent := state.Entry{Event: "operation", Principal: resource.PrincipalString(g.Principal), Resource: req.Target.ID,
		Action: string(kind), Outcome: string(resource.OpSucceeded), PermitID: g.PermitID}
	if e != nil {
		ent.Outcome = string(resource.OpFailed) + ":" + string(e.Code)
		ent.Detail = e.Detail
	}
	m.journal(ent)
}

// Sealed to reply_key, as app.discover's answer is: the control plane relays a key it cannot read.
// The admission is an operation permit's, which is the owner's alone; a guest's grant never reaches it.
func (m *Manager) labelsKey(g protocol.Grant, req protocol.OperationRequest, version int) Outcome {
	fail := func(e *resource.Error) Outcome {
		m.journalOutcome(g, req, resource.OpLabelsKey, e)
		return Outcome{Key: req.Key, State: resource.OpFailed, Error: e}
	}
	_, err := m.admitResource(req.Target, resource.KindMachine)
	m.logAdmission(g, protocol.ActLabelsKey, req.Target, err)
	if err != nil {
		return fail(resource.AsError(err))
	}
	a, aerr := m.decodeArgs(resource.OpLabelsKey, req, version)
	if aerr != nil {
		return fail(aerr)
	}
	replyKey, err := protocol.DecodeBase64URL(a.lk.ReplyKey)
	if err == nil {
		err = protocol.CheckReplyKey(replyKey)
	}
	if err != nil {
		return fail(resource.Errorf(resource.ErrInvalidArgument, "reply_key is not a P-256 key", ""))
	}
	sealed, err := protocol.SealLabelsKey(replyKey, req.Key, m.cfg.LabelsKey)
	if err != nil {
		return fail(resource.Errorf(resource.ErrInternal, "labels key not sealed", err.Error()))
	}
	m.journalOutcome(g, req, resource.OpLabelsKey, nil)
	return Outcome{Key: req.Key, State: resource.OpSucceeded, Sealed: protocol.EncodeBase64URL(sealed)}
}
