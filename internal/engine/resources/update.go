// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/selfupdate"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
)

// machine.update: the engine applies its own rule to the version asked for, whatever the
// permit says, and starts the installer, which verifies the release against the pinned key.
// No operation record is kept: what is left of it is the engine's version, which the next
// hello reports.
func (m *Manager) machineUpdate(ctx context.Context, g protocol.Grant, request []byte, req protocol.OperationRequest, version int) Outcome {
	fail := func(e *resource.Error) Outcome {
		m.journalUpdate(g, req, "", e)
		return Outcome{Key: req.Key, State: resource.OpFailed, Error: e}
	}
	_, err := m.admitResource(req.Target, resource.KindMachine)
	if err == nil && g.Principal != m.cfg.Owner {
		// The verifier admits no one else to an operation; this does not rest on it.
		err = resource.NotFound()
	}
	m.logAdmission(g, protocol.ActMachineUpdate, req.Target, err)
	if err != nil {
		return fail(resource.AsError(err))
	}
	if m.cfg.Update == nil || m.cfg.EngineVersion == nil {
		return fail(resource.Errorf(resource.ErrUnsupported, "This engine does not update itself.", ""))
	}
	a, aerr := decodeArgs(resource.OpMachineUpdate, req, version)
	if aerr != nil {
		return fail(aerr)
	}
	h := protocol.RequestHash(request)
	hash := protocol.EncodeBase64URL(h[:])
	// One attempt at a time, and a start no sooner than updateFloor after the last: whatever asks,
	// this machine does not keep its installer running.
	if !m.updateMu.TryLock() {
		return fail(resource.Errorf(resource.ErrBusy, "An update is starting on this machine.", ""))
	}
	defer m.updateMu.Unlock()
	if m.updateKey == req.Key {
		if m.updateHash != hash {
			return fail(resource.Errorf(resource.ErrIdempotencyMismatch, "idempotency key reused with another request", ""))
		}
		return m.updateOut
	}
	already, cerr := selfupdate.Check(m.cfg.EngineVersion(), a.mu.Version)
	if cerr != nil {
		return fail(resource.AsError(cerr))
	}
	if !already {
		now := m.cfg.Now()
		if !m.updateAt.IsZero() && now.Sub(m.updateAt) < updateFloor && now.After(m.updateAt.Add(-updateFloor)) {
			return fail(resource.Errorf(resource.ErrBusy, "An update started on this machine a moment ago.", ""))
		}
		m.updateAt = now
		if err := m.cfg.Update(ctx, a.mu.Version); err != nil {
			return fail(resource.AsError(err))
		}
	}
	m.journalUpdate(g, req, a.mu.Version, nil)
	m.updateKey, m.updateHash = req.Key, hash
	m.updateOut = Outcome{Key: req.Key, State: resource.OpSucceeded}
	return m.updateOut
}

const updateFloor = time.Minute

func (m *Manager) journalUpdate(g protocol.Grant, req protocol.OperationRequest, to string, e *resource.Error) {
	ent := state.Entry{Event: "operation", Principal: resource.PrincipalString(g.Principal), Resource: req.Target.ID,
		Action: string(resource.OpMachineUpdate), Outcome: string(resource.OpSucceeded), PermitID: g.PermitID, Detail: to}
	if e != nil {
		ent.Outcome = string(resource.OpFailed) + ":" + string(e.Code)
		ent.Detail = e.Detail
	}
	m.journal(ent)
}
