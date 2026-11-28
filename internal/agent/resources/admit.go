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
	"errors"
	"net/netip"

	"github.com/lem-app/lem/internal/agent/resources/attach"
	"github.com/lem-app/lem/internal/agent/resources/loopback"
	"github.com/lem-app/lem/internal/agent/resources/provider"
	"github.com/lem-app/lem/internal/agent/resources/resource"
	"github.com/lem-app/lem/internal/agent/resources/state"
	"github.com/lem-app/lem/internal/protocol"
)

// admit runs ADR-0004 §6.3 steps 1-5 in order, for a stream (live is
// Lease.Grant's bool) or an operation (live is checked here against CP
// time). Every failure is NotFound(), indistinguishable from a missing
// resource. A degraded state answers state_unavailable once the grant
// itself has passed steps 1-4. On success it returns the row (nil for
// *.create, whose target is the machine).
func (m *Manager) admit(g protocol.Grant, live bool, act protocol.Action, target resource.Ref, kind resource.Kind) (*state.Resource, error) {
	if err := m.admitGrant(g, live, act, target); err != nil {
		return nil, err
	}
	return m.admitResource(target, kind)
}

// admitGrant is steps 1-4, then the degraded check.
func (m *Manager) admitGrant(g protocol.Grant, live bool, act protocol.Action, target resource.Ref) error {
	// 1. The grant is live: not expired, not revoked, epoch current. While
	// degraded the persisted epoch and revocations are unknown; the
	// request is refused below with state_unavailable regardless.
	degraded := m.cfg.Store.Degraded() != ""
	if !live || (!degraded && (g.PolicyEpoch < m.cfg.Store.PolicyEpochMax() || m.cfg.Store.Revoked(g.PermitID))) {
		return resource.NotFound()
	}
	// 2. The principal is the enrolled owner.
	if g.Principal != m.cfg.Owner {
		return resource.NotFound()
	}
	// 3. The target is in the grant's scopes, on this machine. 4. The
	// action is in that scope.
	if g.Machine != m.cfg.MachineID || !inScope(g, target, act) {
		return resource.NotFound()
	}
	if degraded {
		return state.ErrUnavailable
	}
	return nil
}

// admitResource is step 5.
func (m *Manager) admitResource(target resource.Ref, kind resource.Kind) (*state.Resource, error) {
	if target.Kind == resource.KindMachine {
		if target.ID != m.cfg.MachineID || kind != resource.KindMachine {
			return nil, resource.NotFound()
		}
		return nil, nil
	}
	// 5. The resource exists, is active, and is of the kind the purpose
	// needs.
	st := m.cfg.Store.Snapshot()
	i := st.Find(target.ID)
	if target.Kind != kind || i < 0 || st.Resources[i].Ref.Kind != kind {
		return nil, resource.NotFound()
	}
	r := st.Resources[i]
	return &r, nil
}

func inScope(g protocol.Grant, target resource.Ref, act protocol.Action) bool {
	for _, s := range g.Scopes {
		if s.Resource != target {
			continue
		}
		for _, a := range s.Actions {
			if a == act {
				return true
			}
		}
	}
	return false
}

func (m *Manager) logAdmission(g protocol.Grant, act protocol.Action, ref resource.Ref, err error) {
	outcome := "admitted"
	if err != nil {
		outcome = string(resource.CodeOf(err))
	}
	m.journal(state.Entry{Event: "admission", Principal: resource.PrincipalString(g.Principal), PermitID: g.PermitID,
		Resource: ref.ID, Action: string(act), Outcome: outcome})
}

// OpenTerminalStream admits a "terminal" SYN and attaches to the
// terminal: ADR-0004 §6.3 steps 1-6, then §4.1.3. cols and rows are the
// SYN's (2..1000). The stream is closed by the agent when the lease ends
// or is revoked and when the terminal is stopped; the caller closes it on
// FIN or reset.
func (m *Manager) OpenTerminalStream(ctx context.Context, l protocol.Lease, ref protocol.Ref, mode provider.AttachMode, cols, rows uint16) (*attach.Stream, error) {
	g, live := l.Grant()
	r, err := m.admit(g, live, protocol.ActTerminalAttach, ref, resource.KindTerminal)
	if err == nil && !active(*r) {
		err = resource.NotFound()
	}
	m.logAdmission(g, protocol.ActTerminalAttach, ref, err)
	if err != nil {
		return nil, err
	}
	if mode != provider.AttachControl {
		return nil, resource.Errorf(resource.ErrUnsupported, "view mode is not supported", string(mode))
	}
	if cols < 2 || cols > 1000 || rows < 2 || rows > 1000 {
		return nil, resource.Errorf(resource.ErrInvalidArgument, "cols and rows must be 2 to 1000", "")
	}
	// 6. The provider can attach it.
	cmd, err := m.cfg.Terminals.Attach(ctx, ref.ID, mode)
	if err != nil {
		return nil, resource.AsError(err)
	}
	s, err := attach.Open(cmd, cols, rows, m.acquire(ref.ID))
	if err != nil {
		var re *attach.RefusedError
		if errors.As(err, &re) {
			return nil, resource.Errorf(resource.ErrUnavailable, "terminal attachment refused", re.Msg)
		}
		return nil, resource.AsError(err)
	}
	unregister := m.register(ref.ID, func() { _ = s.Close() })
	go func() {
		select {
		case <-l.Done():
		case <-s.Done():
		}
		_ = s.Close()
		unregister()
	}()
	return s, nil
}

// acquire is the attachment cap (§4.1.3): at most MaxAttachments per
// terminal. Each change is reflected in the inventory.
func (m *Manager) acquire(id string) func() (func(), string) {
	return func() (func(), string) {
		m.attMu.Lock()
		if m.attached[id] >= m.cfg.MaxAttachments {
			m.attMu.Unlock()
			return nil, "attachment limit reached"
		}
		m.attached[id]++
		m.attMu.Unlock()
		m.touchAttached(id, true)
		return func() {
			m.attMu.Lock()
			if m.attached[id]--; m.attached[id] <= 0 {
				delete(m.attached, id)
			}
			m.attMu.Unlock()
			m.touchAttached(id, false)
		}, ""
	}
}

func (m *Manager) touchAttached(id string, attaching bool) {
	now := m.cfg.Now()
	_ = m.update(func(st *state.State) error {
		if i := st.Find(id); i >= 0 && st.Resources[i].Terminal != nil && attaching {
			t := now.UTC()
			st.Resources[i].Terminal.Status.LastAttachedAt = &t
		}
		return nil
	})
}

// Attached is the live attachment count of a terminal.
func (m *Manager) Attached(id string) int {
	m.attMu.Lock()
	defer m.attMu.Unlock()
	return m.attached[id]
}

// OpenAppStream admits an "http" or "websocket" SYN (a SYN without a type
// is http) and binds it to the app's fixed upstream: ADR-0004 §6.3 steps
// 1-6, then §4.2. clientIP, when valid, becomes X-Forwarded-For.
func (m *Manager) OpenAppStream(ctx context.Context, l protocol.Lease, ref protocol.Ref, clientIP netip.Addr) (*loopback.Upstream, error) {
	g, live := l.Grant()
	r, err := m.admit(g, live, protocol.ActAppOpen, ref, resource.KindApp)
	m.logAdmission(g, protocol.ActAppOpen, ref, err)
	if err != nil {
		return nil, err
	}
	// 6. The resolver can resolve it.
	t, err := m.cfg.Apps.Resolve(ctx, r.App.Spec.Upstream)
	if err != nil {
		return nil, resource.AsError(err)
	}
	guard := loopback.Guard{Target: t.Addr, Pin: r.App.Pin, ProcRoot: m.cfg.ProcRoot}
	u := loopback.NewUpstream(t, guard, m.transport(ref.ID, guard), clientIP)
	unregister := m.register(ref.ID, func() { _ = u.Close() })
	go func() {
		select {
		case <-l.Done():
		case <-u.Done():
		}
		_ = u.Close()
		unregister()
	}()
	return u, nil
}

// cpLive reports whether an operation grant is still within NotAfter, in
// CP time.
func (m *Manager) cpLive(g protocol.Grant) bool {
	now, ok := m.cfg.CPNow()
	return ok && now.Before(g.NotAfter)
}
