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

// appDiscover is app.discover (ADR-0004 §4.4), called once admitGrant
// admitted g (§6.3 steps 1-4: live, the owner, the machine in scope with
// the app.discover action). It lists the loopback ports the engine could
// serve as an app (loopback.Discover), leaving out the ports already apps
// here and the engine's own sockets, and seals the list to the request's
// reply_key (protocol.SealDiscovery), so the control plane, which relays
// operation.result, cannot read it.
//
// Nothing is kept: no operation record, no idempotency entry, no state
// write, no cache; a resend scans again. The journal records that the
// owner asked and the outcome, never the list. It is not read-only: the
// listing reads tables only, but the titles send one bounded, guarded
// HTTP GET to each of the engine's user's own listeners not on the skip
// list, on every request, never to another user's, and a listener that
// serves one client only can be used up by it (loopback/title.go). It
// grants nothing: connecting an entry is app.create, with all of §4.2.
func (m *Manager) appDiscover(ctx context.Context, g protocol.Grant, req protocol.OperationRequest, version int) Outcome {
	fail := func(e *resource.Error) Outcome {
		m.journalDiscover(g, req, e)
		return Outcome{Key: req.Key, State: resource.OpFailed, Error: e}
	}
	// Step 5: the target is this machine.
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
	a, aerr := decodeArgs(resource.OpAppDiscover, req, version)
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
		// A table that cannot be read or does not parse: as the guard,
		// refuse rather than answer from a partial view.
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

// appPorts is the ports of this machine's apps, either address.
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

// journalDiscover records that the owner asked and how it ended: no args
// and nothing of the answer.
func (m *Manager) journalDiscover(g protocol.Grant, req protocol.OperationRequest, e *resource.Error) {
	ent := state.Entry{Event: "operation", Principal: resource.PrincipalString(g.Principal), Resource: req.Target.ID,
		Action: string(resource.OpAppDiscover), Outcome: string(resource.OpSucceeded), PermitID: g.PermitID}
	if e != nil {
		ent.Outcome = string(resource.OpFailed) + ":" + string(e.Code)
		ent.Detail = e.Detail
	}
	m.journal(ent)
}
