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

// The list goes back in the operation's sealed reply, which the control plane cannot read. Nothing
// is kept, and the journal never records the list.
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
	if _, aerr := decodeArgs(resource.OpAppDiscover, req, version); aerr != nil {
		return fail(aerr)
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
	// Encoded as the reply will carry it, which drops listeners from the end past the cap.
	pt, err := wire.EncodeAppDiscovery(d)
	if err == nil {
		d, err = wire.DecodeAppDiscovery(pt)
	}
	if err != nil {
		return fail(resource.Errorf(resource.ErrInternal, "discovery answer refused", err.Error()))
	}
	m.journalDiscover(g, req, nil)
	return Outcome{Key: req.Key, State: resource.OpSucceeded, Discovery: &d}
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
	ent := state.Entry{Event: "operation", Principal: resource.PrincipalString(g.Principal), Resource: req.Target.ID,
		Action: string(resource.OpAppDiscover), Outcome: string(resource.OpSucceeded), PermitID: g.PermitID}
	if e != nil {
		ent.Outcome = string(resource.OpFailed) + ":" + string(e.Code)
		ent.Detail = e.Detail
	}
	m.journal(ent)
}
