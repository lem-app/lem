// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"errors"
	"log"

	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

func (m *Manager) terminalsLack() []string {
	if m.cfg.Holder == nil {
		return nil
	}
	return m.cfg.Holder.Lacks()
}

// terminalsRestart ends the holder an update left running, with every terminal in it. A holder
// that lacks nothing is left alone: a request sent again ends no terminal opened since.
func (m *Manager) terminalsRestart(ctx context.Context, g protocol.Grant, req protocol.OperationRequest, version int) Outcome {
	fail := func(e *resource.Error) Outcome {
		m.journalMachine(g, req, "", e)
		return Outcome{Key: req.Key, State: resource.OpFailed, Error: e}
	}
	_, err := m.admitResource(req.Target, resource.KindMachine)
	if err == nil && (g.Principal != m.cfg.Owner || g.Via != "") {
		// The verifier admits no one else to an operation; this does not rest on it.
		err = resource.NotFound()
	}
	m.logAdmission(g, protocol.ActTerminalsRestart, req.Target, err)
	if err != nil {
		return fail(resource.AsError(err))
	}
	if _, aerr := decodeArgs(resource.OpTerminalsRestart, req, version); aerr != nil {
		return fail(aerr)
	}
	if !m.holderMu.TryLock() {
		return fail(resource.Errorf(resource.ErrBusy, "The terminals on this machine are restarting.", ""))
	}
	defer m.holderMu.Unlock()
	if m.cfg.Holder == nil {
		return fail(errNoHolder)
	}
	if err := m.cfg.Holder.Restart(ctx); err != nil {
		log.Printf("resources: %s: %v", req.Kind, err)
		said := "The terminals did not restart, and those open stay open. Lem Engine's log on the machine says why."
		if errors.Is(err, ptyholder.ErrNoHolder) {
			said = "The terminals are closed, and the new version has not started yet. lem status on the machine says why."
		}
		return fail(resource.Errorf(resource.ErrUnavailable, said, ""))
	}
	m.journalMachine(g, req, "", nil)
	return Outcome{Key: req.Key, State: resource.OpSucceeded}
}
