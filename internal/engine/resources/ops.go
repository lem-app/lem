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
	"encoding/json"
	"errors"
	"log"
	"net/netip"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/loopback"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Outcome is an operation's result as operation.result reports it.
type Outcome struct {
	Key    string
	OpID   string
	State  resource.OpState
	Target *resource.Ref
	Error  *resource.Error
	// Sealed is a succeeded app.discover's answer, sealed to the request's
	// reply_key (discover.go).
	Sealed string
}

// Result is the operation.result for the operation.request whose envelope
// id is requestID. The envelope is filled by wire.Encode.
func (o Outcome) Result(requestID string) wire.OperationResult {
	r := wire.OperationResult{RequestID: requestID, Key: o.Key, OpID: o.OpID, State: string(o.State), Error: o.Error.Wire(),
		Sealed: o.Sealed}
	if o.Target != nil {
		r.Target = &wire.Ref{Kind: string(o.Target.Kind), ID: o.Target.ID}
	}
	return r
}

// RefusedResult is the operation.result for a request whose permit or
// document ForOperationRequest refused: not_found, with the audit reason
// for the control plane (never relayed), and no key.
func RefusedResult(requestID string, err error) wire.OperationResult {
	r := wire.OperationResult{RequestID: requestID, State: string(resource.OpFailed), Error: resource.NotFound().Wire()}
	var re *protocol.RejectError
	if errors.As(err, &re) {
		r.Reason = string(re.Reason)
	}
	return r
}

func outcomeOf(op resource.Operation) Outcome {
	t := op.Target
	o := Outcome{Key: op.Key, OpID: op.ID, State: op.State, Target: &t}
	if op.Error != nil {
		e := *op.Error
		o.Error = &e
	}
	return o
}

// args is the decoded args of an admitted request.
type args struct {
	tc *wire.TerminalCreateArgs
	ac *wire.AppCreateArgs
	rn *wire.RenameArgs
	sg *wire.ShareGrantArgs
	ad *wire.AppDiscoverArgs
}

// ApplyOperation runs an operation the verifier verified
// (PermitVerifier.VerifyOperationRequest): op binds the grant, the exact
// request bytes (whose RequestHash keys idempotency) and the document. The
// engine acts only on that document. A VerifiedOperation the verifier did
// not make is refused as not_found (review 1 S9).
//
// Order: the §6.3 grant checks (steps 1-4); idempotency on (principal,
// key): the same key and hash return the existing operation in whatever
// state, a different hash is idempotency_mismatch, and this comes before
// step 5 so that a resend of a stop or delete that succeeded returns that
// operation (§3.4, review 1 S2); step 5; args validation; one active
// operation per resource (busy); the write-ahead persist, in which a
// create is refused name_taken if its name is held (names.go); the step;
// the final persist. accepted, if not nil, is called once the operation runs.
//
// A rename (terminal.rename, app.rename) has no step: its name check, the
// new label and the operation, finished, are one write (rename).
//
// version is the control version of the session that carried the
// document: its args are checked at it (wire.DecodeOperationAt), so a
// document that version does not define (an app share.grant below 4) is
// refused as invalid_argument, whatever the verifier let through.
func (m *Manager) ApplyOperation(ctx context.Context, op protocol.VerifiedOperation, version int, accepted func(Outcome)) Outcome {
	if !op.Valid() {
		return Outcome{State: resource.OpFailed, Error: resource.NotFound()}
	}
	return m.applyOperation(ctx, op.Grant(), op.Request(), op.Document(), version, accepted)
}

func (m *Manager) applyOperation(ctx context.Context, g protocol.Grant, request []byte, req protocol.OperationRequest, version int, accepted func(Outcome)) Outcome {
	kind := resource.OpKind(req.Kind)
	fail := func(e *resource.Error) Outcome { return Outcome{Key: req.Key, State: resource.OpFailed, Error: e} }

	var targetKind resource.Kind
	switch kind {
	case resource.OpTerminalCreate, resource.OpAppCreate, resource.OpAppDiscover:
		targetKind = resource.KindMachine
	case resource.OpTerminalStop, resource.OpTerminalRename:
		targetKind = resource.KindTerminal
	case resource.OpAppDelete, resource.OpAppRename:
		targetKind = resource.KindApp
	case resource.OpShareGrant:
		targetKind = req.Target.Kind // a terminal or an app: the permit's scope says which
		if targetKind != resource.KindTerminal && targetKind != resource.KindApp {
			return fail(resource.NotFound())
		}
	default:
		return fail(resource.NotFound())
	}
	if err := m.admitGrant(g, m.cpLive(g), kind.Action(), req.Target); err != nil {
		m.logAdmission(g, kind.Action(), req.Target, err)
		return fail(resource.AsError(err))
	}
	if kind == resource.OpAppDiscover {
		// Nothing is kept: no operation record, no idempotency entry, no
		// state write (discover.go).
		return m.appDiscover(ctx, g, req, version)
	}

	hash := resource.Hash(protocol.RequestHash(request))
	principal := resource.PrincipalString(g.Principal)
	now := m.cfg.Now().UTC()

	m.opMu.Lock()
	if prior := findByKey(m.cfg.Store.Snapshot(), principal, req.Key); prior != nil {
		o := *prior
		m.opMu.Unlock()
		m.logAdmission(g, kind.Action(), req.Target, nil)
		if o.RequestHash != hash {
			return fail(resource.Errorf(resource.ErrIdempotencyMismatch, "idempotency key reused with another request", o.ID))
		}
		return outcomeOf(o)
	}
	var err error
	if kind.Renames() {
		err = m.admitNamed(req.Target, targetKind)
	} else {
		_, err = m.admitResource(req.Target, targetKind)
	}
	if err != nil && kind == resource.OpAppDelete && m.quarantined(req.Target) {
		err = nil // §5: a quarantined app can still be deleted
	}
	m.logAdmission(g, kind.Action(), req.Target, err)
	if err != nil {
		m.opMu.Unlock()
		return fail(resource.AsError(err))
	}
	// Restart reconciliation must be complete for the kind's resources: app
	// operations need no tmux (review 1 N1).
	if ready := m.appsReady && (m.termsReady || targetKind == resource.KindApp || kind == resource.OpAppCreate); !ready {
		m.opMu.Unlock()
		return fail(resource.Errorf(resource.ErrUnavailable, "engine is reconciling", ""))
	}
	op := resource.Operation{ID: resource.NewID(resource.PrefixOperation, now), Key: req.Key, Principal: principal,
		Kind: kind, Target: req.Target, RequestHash: hash, State: resource.OpRunning, CreatedAt: now}
	a, aerr := decodeArgs(kind, req, version)
	if aerr == nil && kind.Creates() {
		prefix := resource.PrefixTerminal
		op.Target.Kind = resource.KindTerminal
		if kind == resource.OpAppCreate {
			prefix, op.Target.Kind = resource.PrefixApp, resource.KindApp
		}
		op.Target.ID = resource.NewID(prefix, now)
		if len(m.cfg.Store.Snapshot().Resources) >= m.cfg.maxResources {
			aerr = resource.Errorf(resource.ErrTooLarge, "too many resources", "")
		}
	}
	if active := m.active[op.Target.ID]; aerr == nil && active != "" {
		aerr = &resource.Error{Code: resource.ErrBusy, Message: "another operation is running on this resource", Retryable: true, ActiveOp: active}
	}
	// refuse records op as refused, so that a resend of its key gets the
	// same answer, and ends the opMu section.
	refuse := func(aerr *resource.Error) Outcome {
		// Kept only as long as idempotency needs (MaxRefusedOps).
		op.State, op.Error, op.FinishedAt, op.Refused = resource.OpFailed, aerr, &now, true
		err := m.update(func(st *state.State) error {
			st.Operations = append(st.Operations, op)
			st.CapOperations(resource.MaxFinishedOps, resource.MaxRefusedOps)
			return nil
		})
		m.opMu.Unlock()
		m.journalOp(op, req.Args)
		if err != nil {
			return fail(resource.AsError(err))
		}
		return outcomeOf(op)
	}
	if aerr != nil {
		return refuse(aerr)
	}
	if kind.Renames() {
		return m.rename(op, a.rn.Label, req.Args, refuse)
	}
	if kind == resource.OpShareGrant {
		return m.shareGrant(op, g, a.sg, req.Args, refuse)
	}
	label := ""
	switch kind {
	case resource.OpTerminalCreate:
		label = a.tc.Label
	case resource.OpAppCreate:
		label = a.ac.Label
	}

	// Write-ahead: the operation as running, and for terminal.create the
	// new row as starting (so its tmux name is fixed), in one atomic write,
	// before tmux or the network is touched (§3.4). A create's name is
	// checked in the same write (names.go): under opMu, which orders every
	// create, and under the store's lock, which orders every other write
	// (adoption names its rows in its own), so of two creates of one name
	// exactly one gets it.
	var prev resource.TerminalState
	var taken *resource.Error
	err = m.update(func(st *state.State) error {
		if kind.Creates() {
			if taken = m.nameTaken(st, op.Target.Kind, label, ""); taken != nil {
				return taken
			}
		}
		st.Operations = append(st.Operations, op)
		st.CapOperations(resource.MaxFinishedOps, resource.MaxRefusedOps)
		switch kind {
		case resource.OpTerminalCreate:
			st.Resources = append(st.Resources, state.Resource{
				Meta: resource.Meta{Ref: op.Target, Label: a.tc.Label, CreatedAt: now, UpdatedAt: now},
				Terminal: &state.TerminalRecord{
					Spec:   resource.TerminalSpec{Cwd: a.tc.Cwd, Cols: uint16(a.tc.Cols), Rows: uint16(a.tc.Rows)},
					Status: resource.TerminalStatus{State: resource.TermStarting},
					Local:  resource.TerminalLocal{Session: "lem-" + op.Target.ID},
				},
			})
		case resource.OpTerminalStop:
			i := st.Find(op.Target.ID)
			if i < 0 {
				return resource.NotFound()
			}
			r := &st.Resources[i]
			prev = r.Terminal.Status.State
			if !prev.Ended() {
				r.Terminal.Status.State, r.UpdatedAt = resource.TermStopping, now
			}
		}
		return nil
	})
	if taken != nil {
		return refuse(taken)
	}
	if err != nil {
		m.opMu.Unlock()
		return fail(resource.AsError(err))
	}
	m.active[op.Target.ID] = op.ID
	if kind == resource.OpAppCreate {
		m.creating[op.Target.ID] = label // its row is added when it finishes
	}
	m.opMu.Unlock()
	if accepted != nil {
		accepted(outcomeOf(op))
	}
	if m.hooks.running != nil {
		m.hooks.running(kind)
	}

	var finalize func(*state.State)
	var opErr *resource.Error
	started := m.cfg.Now()
	switch kind {
	case resource.OpTerminalCreate:
		finalize, opErr, err = m.runTerminalCreate(ctx, op, a.tc)
		// Which half of a create that stays "starting" stalled: tmux
		// here, or the state write and the inventory after it.
		log.Printf("resources: %s %s %s: tmux returned after %s (error %v, %v)", op.Kind, op.ID, op.Target.ID,
			m.cfg.Now().Sub(started).Round(time.Millisecond), opErr, err)
	case resource.OpTerminalStop:
		finalize, opErr = m.runTerminalStop(ctx, op, prev)
	case resource.OpAppCreate:
		finalize, opErr = m.runAppCreate(ctx, op, a.ac)
	case resource.OpAppDelete:
		finalize = func(st *state.State) { removeApp(st, op.Target) }
	}
	if errors.Is(err, errKilled) {
		return fail(resource.Errorf(resource.ErrInternal, "killed", ""))
	}
	done := m.cfg.Now().UTC()
	op.FinishedAt = &done
	op.State, op.Error = resource.OpSucceeded, opErr
	if opErr != nil {
		op.State = resource.OpFailed
	}
	err = m.update(func(st *state.State) error {
		finalize(st)
		if o := st.FindOp(op.ID); o != nil {
			*o = op
		}
		return nil
	})
	m.opMu.Lock()
	delete(m.active, op.Target.ID)
	delete(m.creating, op.Target.ID)
	m.opMu.Unlock()
	if kind == resource.OpAppDelete || (kind == resource.OpTerminalStop && opErr == nil) {
		m.closeStreams(op.Target.ID, true)
	}
	m.journalOp(op, req.Args)
	m.kickReconcile()
	log.Printf("resources: %s %s %s: %s after %s, inventory update kicked (state write error %v)", op.Kind, op.ID,
		op.Target.ID, op.State, m.cfg.Now().Sub(started).Round(time.Millisecond), err)
	if err != nil {
		return fail(resource.AsError(err))
	}
	return outcomeOf(op)
}

// rename is terminal.rename and app.rename, called with opMu held (it
// ends the section). One write checks the name, sets the label and
// records the operation as succeeded: nothing outside state.json changes,
// so there is no step for a write-ahead to cover, and a rename is never
// left running. The check is in the same write as the label, under opMu
// (which orders it with every create and rename) and the store's lock
// (adoption), so of two that want one name exactly one gets it, as for
// creates (names.go). A name only this resource holds is free for it,
// and a rename that keeps the name (case or outer spaces) is never
// refused. Only the label and updated_at change: the terminal's tmux
// session, the app's route, its origin (derived from IDs, origin.go) and
// every open stream are left as they are. A refusal (name_taken) is
// recorded, so a resend of its key gets the same answer.
func (m *Manager) rename(op resource.Operation, label string, rawArgs json.RawMessage, refuse func(*resource.Error) Outcome) Outcome {
	now := op.CreatedAt
	var taken *resource.Error
	done := op
	done.State, done.FinishedAt = resource.OpSucceeded, &now
	err := m.update(func(st *state.State) error {
		i := st.Find(op.Target.ID)
		if i < 0 || st.Resources[i].Ref.Kind != op.Target.Kind {
			return resource.NotFound() // pruned since it was admitted
		}
		r := &st.Resources[i]
		if !sameName(r.Label, label) {
			if taken = m.nameTaken(st, op.Target.Kind, label, op.Target.ID); taken != nil {
				return taken
			}
		}
		if r.Label != label {
			r.Label, r.UpdatedAt = label, now
		}
		st.Operations = append(st.Operations, done)
		st.CapOperations(resource.MaxFinishedOps, resource.MaxRefusedOps)
		return nil
	})
	if taken != nil {
		return refuse(taken)
	}
	m.opMu.Unlock()
	if err != nil {
		return Outcome{Key: op.Key, State: resource.OpFailed, Error: resource.AsError(err)}
	}
	m.journalOp(done, rawArgs)
	log.Printf("resources: %s %s %s: %s", done.Kind, done.ID, done.Target.ID, done.State)
	return outcomeOf(done)
}

func (m *Manager) journalOp(op resource.Operation, rawArgs json.RawMessage) {
	e := state.Entry{Event: "operation", Principal: op.Principal, Resource: op.Target.ID, Action: string(op.Kind),
		Outcome: string(op.State), OpID: op.ID, Args: rawArgs}
	if op.Error != nil {
		e.Outcome += ":" + string(op.Error.Code)
		e.Detail = op.Error.Detail
	}
	m.journal(e)
}

func (m *Manager) quarantined(ref resource.Ref) bool {
	st := m.cfg.Store.Snapshot()
	if st == nil {
		return false
	}
	for _, raw := range st.Quarantined {
		if r, ok := state.QuarantinedRef(raw); ok && r == ref {
			return true
		}
	}
	return false
}

func removeApp(st *state.State, ref resource.Ref) {
	if i := st.Find(ref.ID); i >= 0 {
		st.Resources = append(st.Resources[:i], st.Resources[i+1:]...)
		return
	}
	for i, raw := range st.Quarantined {
		if r, ok := state.QuarantinedRef(raw); ok && r == ref {
			st.Quarantined = append(st.Quarantined[:i], st.Quarantined[i+1:]...)
			return
		}
	}
}

// decodeArgs validates the document's args with the wire contract's strict
// decoder, at version, the carrying session's (wire.DecodeOperationAt).
// The document is rebuilt from ForOperationRequest's fields (key, kind,
// target, args) so that what is validated is exactly what the engine acts
// on.
func decodeArgs(kind resource.OpKind, req protocol.OperationRequest, version int) (args, *resource.Error) {
	doc, err := json.Marshal(struct {
		Key    string          `json:"key"`
		Kind   string          `json:"kind"`
		Target wire.Ref        `json:"target"`
		Args   json.RawMessage `json:"args"`
	}{req.Key, string(kind), wire.Ref{Kind: string(req.Target.Kind), ID: req.Target.ID}, req.Args})
	if err != nil {
		return args{}, resource.Errorf(resource.ErrInvalidArgument, "invalid arguments", err.Error())
	}
	v, err := wire.DecodeOperationAt(doc, version)
	if err != nil {
		return args{}, resource.Errorf(resource.ErrInvalidArgument, "invalid arguments", err.Error())
	}
	switch d := v.(type) {
	case *wire.TerminalCreate:
		if err := resource.ValidateNewLabel(d.Args.Label); err != nil {
			return args{}, resource.AsError(err)
		}
		return args{tc: &d.Args}, nil
	case *wire.AppCreate:
		if err := resource.ValidateNewLabel(d.Args.Label); err != nil {
			return args{}, resource.AsError(err)
		}
		return args{ac: &d.Args}, nil
	case *wire.TerminalRename:
		if err := resource.ValidateNewLabel(d.Args.Label); err != nil {
			return args{}, resource.AsError(err)
		}
		return args{rn: &d.Args}, nil
	case *wire.AppRename:
		if err := resource.ValidateNewLabel(d.Args.Label); err != nil {
			return args{}, resource.AsError(err)
		}
		return args{rn: &d.Args}, nil
	case *wire.ShareGrant:
		return args{sg: &d.Args}, nil
	case *wire.AppDiscover:
		return args{ad: &d.Args}, nil
	}
	return args{}, nil
}

func (m *Manager) runTerminalCreate(ctx context.Context, op resource.Operation, a *wire.TerminalCreateArgs) (func(*state.State), *resource.Error, error) {
	if h := m.hooks.beforeNewSession; h != nil {
		if err := h(); err != nil {
			return nil, nil, errKilled
		}
	}
	spec := resource.TerminalSpec{Cwd: a.Cwd, Cols: uint16(a.Cols), Rows: uint16(a.Rows)}
	status, err := m.terminals.Create(ctx, op.Target.ID, spec)
	if h := m.hooks.afterNewSession; h != nil {
		if err := h(); err != nil {
			return nil, nil, errKilled
		}
	}
	now := m.cfg.Now().UTC()
	if err != nil {
		e := resource.AsError(err)
		return func(st *state.State) {
			i := st.Find(op.Target.ID)
			if i < 0 {
				return
			}
			if e.Code == resource.ErrInvalidArgument || e.Code == resource.ErrUnsupported {
				// The request never became a terminal: no row is left behind.
				st.Resources = append(st.Resources[:i], st.Resources[i+1:]...)
				return
			}
			r := &st.Resources[i]
			r.Terminal.Status.State, r.Terminal.EndedAt, r.UpdatedAt = resource.TermFailed, &now, now
		}, e, nil
	}
	return func(st *state.State) {
		if i := st.Find(op.Target.ID); i >= 0 {
			r := &st.Resources[i]
			r.Terminal.Status.State, r.UpdatedAt = resource.TermRunning, now
			if status.Local != nil {
				r.Terminal.Local = *status.Local
			}
		}
	}, nil, nil
}

func (m *Manager) runTerminalStop(ctx context.Context, op resource.Operation, prev resource.TerminalState) (func(*state.State), *resource.Error) {
	err := m.terminals.Stop(ctx, op.Target.ID)
	now := m.cfg.Now().UTC()
	if err != nil {
		return func(st *state.State) {
			if i := st.Find(op.Target.ID); i >= 0 && !prev.Ended() {
				st.Resources[i].Terminal.Status.State = prev
			}
		}, resource.AsError(err)
	}
	return func(st *state.State) {
		if i := st.Find(op.Target.ID); i >= 0 && !prev.Ended() {
			r := &st.Resources[i]
			r.Terminal.Status.State, r.Terminal.EndedAt, r.UpdatedAt = resource.TermStopped, &now, now
		}
	}, nil
}

func (m *Manager) runAppCreate(ctx context.Context, op resource.Operation, a *wire.AppCreateArgs) (func(*state.State), *resource.Error) {
	cr := loopback.CreateRequest{Port: uint16(a.Port), ListenerUID: a.ListenerUID}
	if a.Addr != "" {
		addr, err := netip.ParseAddr(a.Addr)
		if err != nil {
			return func(*state.State) {}, resource.Errorf(resource.ErrInvalidArgument, "bad address", a.Addr)
		}
		cr.Addr = &addr
	}
	up, pin, err := loopback.Choose(ctx, cr, m.cfg.EngineUID, m.cfg.ProcRoot)
	if err == nil {
		err = m.apps.Validate(up)
	}
	if err != nil {
		return func(*state.State) {}, resource.AsError(err)
	}
	reach := loopback.Guard{Target: up.Addr, Pin: pin, ProcRoot: m.cfg.ProcRoot}.Probe(ctx)
	now := m.cfg.Now().UTC()
	return func(st *state.State) {
		st.Resources = append(st.Resources, state.Resource{
			Meta: resource.Meta{Ref: op.Target, Label: a.Label, CreatedAt: now, UpdatedAt: now},
			App:  &state.AppRecord{Spec: resource.AppSpec{Upstream: up}, Pin: pin, Reachability: reach},
		})
	}, nil
}
