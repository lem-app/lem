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
	"log"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/loopback"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
)

// Reconcile is one reconciler pass: restart reconciliation of
// operations if it has not completed yet, then one Observe of the
// terminals, one probe per app, adoption of orphans after state loss, and
// retention. It never restarts a terminal and never kills a session with a
// live pane (that rule is the provider's Classify).
func (m *Manager) Reconcile(ctx context.Context) {
	m.reconcileMu.Lock()
	defer m.reconcileMu.Unlock()
	if m.cfg.Store.Degraded() != "" {
		return
	}
	m.opMu.Lock()
	ready := m.appsReady && m.termsReady
	m.opMu.Unlock()
	if !ready {
		appsOK, termsOK := m.reconcileOps(ctx)
		m.opMu.Lock()
		m.appsReady = m.appsReady || appsOK
		m.termsReady = m.termsReady || termsOK
		m.opMu.Unlock()
		if !termsOK {
			return
		}
	}

	st := m.cfg.Store.Snapshot()
	recorded := map[string]resource.TerminalLocal{}
	reach := map[string]resource.AppReachability{}
	for _, r := range st.Resources {
		switch {
		case r.Terminal != nil && r.Terminal.Status.State == resource.TermRunning && r.Terminal.Local.ServerPID != 0:
			recorded[r.Ref.ID] = r.Terminal.Local
		case r.App != nil:
			reach[r.Ref.ID] = loopback.Guard{Target: r.App.Spec.Upstream.Addr, Pin: r.App.Pin, ProcRoot: m.cfg.ProcRoot}.Probe(ctx)
		}
	}
	statuses, orphans, obsErr := m.terminals.Observe(ctx, recorded)
	var adopted []state.Resource
	if obsErr == nil && m.adopt {
		now := m.cfg.Now().UTC()
		for _, id := range orphans {
			s, err := m.terminals.Adopt(ctx, id)
			if err != nil || s.Local == nil {
				log.Printf("resources: adopt %s: %v", id, err)
				continue
			}
			adopted = append(adopted, state.Resource{
				Meta: resource.Meta{Ref: resource.Ref{Kind: resource.KindTerminal, ID: id},
					Recovered: true, CreatedAt: now, UpdatedAt: now},
				Terminal: &state.TerminalRecord{Status: resource.TerminalStatus{State: s.State, ExitCode: s.ExitCode}, Local: *s.Local},
			})
		}
		m.adopt = false
	}
	now := m.cfg.Now().UTC()
	err := m.update(func(st *state.State) error {
		for i := range st.Resources {
			r := &st.Resources[i]
			switch {
			case r.Terminal != nil && r.Terminal.Status.State == resource.TermRunning:
				if s, ok := statuses[r.Ref.ID]; ok {
					applyStatus(r, s, now)
				} else if obsErr != nil {
					r.Terminal.Status.Unavailable = true
				}
			case r.App != nil:
				if v, ok := reach[r.Ref.ID]; ok {
					r.App.Reachability = v
				}
			}
		}
		for _, a := range adopted {
			if st.Find(a.Ref.ID) < 0 && len(st.Resources) < resource.MaxResources {
				// Named in this write, against the names held now, those
				// adopted before it included (names.go).
				a.Label = freeName(st, resource.KindTerminal, "recovered")
				st.Resources = append(st.Resources, a)
			}
		}
		prune(st, now)
		return nil
	})
	if err != nil {
		log.Printf("resources: reconcile: %v", err)
	}
}

// applyStatus applies an observation to a running terminal row.
func applyStatus(r *state.Resource, s resource.TerminalStatus, now time.Time) {
	t := &r.Terminal.Status
	t.Unavailable = false
	if s.ExitCode != nil {
		t.ExitCode = s.ExitCode
	}
	if s.State != t.State {
		t.State, r.UpdatedAt = s.State, now
		if s.State.Ended() {
			r.Terminal.EndedAt = &now
		}
	}
}

// prune drops finished operations and ended terminals after 30 days
// (decision 9).
func prune(st *state.State, now time.Time) {
	cut := now.Add(-resource.Retention)
	ops := st.Operations[:0]
	for _, op := range st.Operations {
		if op.FinishedAt == nil || op.FinishedAt.After(cut) {
			ops = append(ops, op)
		}
	}
	st.Operations = ops
	rs := st.Resources[:0]
	for _, r := range st.Resources {
		if r.Terminal == nil || r.Terminal.EndedAt == nil || r.Terminal.EndedAt.After(cut) {
			rs = append(rs, r)
		}
	}
	st.Resources = rs
	st.CapOperations(resource.MaxFinishedOps, resource.MaxRefusedOps)
}

// reconcileOps is the restart rule for operations, before any new operation is
// accepted: running operations whose target state was reached succeed,
// others fail interrupted (a starting row becomes failed); queued ones
// fail interrupted and are not re-run. App operations are settled without
// tmux; terminal operations only once tmux answers for every one of them
// (termsOK false: the pass is retried, and terminal operations wait).
func (m *Manager) reconcileOps(ctx context.Context) (appsOK, termsOK bool) {
	st := m.cfg.Store.Snapshot()
	type result struct {
		ok     bool
		status resource.TerminalStatus
	}
	results := map[string]result{}
	termsOK = true
	for _, op := range st.Operations {
		if op.State != resource.OpRunning {
			continue
		}
		switch op.Kind {
		case resource.OpTerminalCreate, resource.OpTerminalStop:
			s, err := m.terminals.Adopt(ctx, op.Target.ID)
			switch {
			case err == nil:
				results[op.ID] = result{ok: op.Kind == resource.OpTerminalCreate, status: s}
			case resource.CodeOf(err) == resource.ErrNotFound:
				results[op.ID] = result{ok: op.Kind == resource.OpTerminalStop}
			default:
				termsOK = false // unavailable: ask again on the next pass
			}
		}
	}
	now := m.cfg.Now().UTC()
	interrupted := resource.Errorf(resource.ErrInterrupted, "the engine restarted during the operation", "")
	var settled []resource.Operation
	err := m.update(func(st *state.State) error {
		for i := range st.Operations {
			op := &st.Operations[i]
			if op.State.Finished() {
				continue
			}
			ok := false
			ri := st.Find(op.Target.ID)
			terminalOp := op.Kind == resource.OpTerminalCreate || op.Kind == resource.OpTerminalStop
			if terminalOp && op.State == resource.OpRunning && !termsOK {
				continue
			}
			switch {
			case op.State == resource.OpQueued:
			case op.Kind == resource.OpAppCreate:
				ok = ri >= 0
			case op.Kind == resource.OpAppDelete:
				ok = ri < 0
				for _, raw := range st.Quarantined {
					if r, found := state.QuarantinedRef(raw); found && r == op.Target {
						ok = false
					}
				}
			default:
				res := results[op.ID]
				ok = res.ok
				if ri >= 0 && st.Resources[ri].Terminal != nil {
					r := &st.Resources[ri]
					switch {
					case op.Kind == resource.OpTerminalCreate && ok:
						r.Terminal.Status.State, r.UpdatedAt = res.status.State, now
						if res.status.Local != nil {
							r.Terminal.Local = *res.status.Local
						}
					case op.Kind == resource.OpTerminalCreate:
						r.Terminal.Status.State, r.Terminal.EndedAt, r.UpdatedAt = resource.TermFailed, &now, now
					case op.Kind == resource.OpTerminalStop && ok:
						r.Terminal.Status.State, r.Terminal.EndedAt, r.UpdatedAt = resource.TermStopped, &now, now
					case op.Kind == resource.OpTerminalStop && r.Terminal.Status.State == resource.TermStopping:
						r.Terminal.Status.State = resource.TermRunning
					}
				}
			}
			op.FinishedAt = &now
			if ok {
				op.State, op.Error = resource.OpSucceeded, nil
			} else {
				e := *interrupted
				op.State, op.Error = resource.OpFailed, &e
			}
			settled = append(settled, *op)
		}
		return nil
	})
	if err != nil {
		log.Printf("resources: restart reconciliation: %v", err)
		return false, false
	}
	for _, op := range settled {
		m.journalOp(op, nil)
	}
	return true, termsOK
}
