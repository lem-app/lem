// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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

type Outcome struct {
	Key    string
	OpID   string
	State  resource.OpState
	Target *resource.Ref
	Error  *resource.Error
	Sealed string
}

func (o Outcome) Result(requestID string) wire.OperationResult {
	r := wire.OperationResult{RequestID: requestID, Key: o.Key, OpID: o.OpID, State: string(o.State), Error: o.Error.Wire(),
		Sealed: o.Sealed}
	if o.Target != nil {
		r.Target = &wire.Ref{Kind: string(o.Target.Kind), ID: o.Target.ID}
	}
	return r
}

// The reason is for the control plane's audit, never relayed.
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

type args struct {
	tc *wire.TerminalCreateArgs
	ac *wire.AppCreateArgs
	rn *wire.RenameArgs
	sg *wire.ShareGrantArgs
	ad *wire.AppDiscoverArgs
	lk *wire.AppDiscoverArgs
	mu *wire.MachineUpdateArgs
}

// Idempotency comes before step 5, so a resend of a stop or delete that succeeded returns that
// operation. Args are checked at the carrying session's version, whatever the verifier let through.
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
	case resource.OpTerminalCreate, resource.OpAppCreate, resource.OpAppDiscover, resource.OpMachineUpdate, resource.OpLabelsKey:
		targetKind = resource.KindMachine
	case resource.OpTerminalStop, resource.OpTerminalRename:
		targetKind = resource.KindTerminal
	case resource.OpAppDelete, resource.OpAppRename:
		targetKind = resource.KindApp
	case resource.OpShareGrant:
		targetKind = req.Target.Kind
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
		return m.appDiscover(ctx, g, req, version)
	}
	if kind == resource.OpMachineUpdate {
		return m.machineUpdate(ctx, g, request, req, version)
	}
	if kind == resource.OpLabelsKey {
		return m.labelsKey(g, req, version)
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
		err = nil // a quarantined app can still be deleted
	}
	m.logAdmission(g, kind.Action(), req.Target, err)
	if err != nil {
		m.opMu.Unlock()
		return fail(resource.AsError(err))
	}
	// App operations need no terminal service.
	if ready := m.appsReady && (m.termsReady || targetKind == resource.KindApp || kind == resource.OpAppCreate); !ready {
		m.opMu.Unlock()
		return fail(resource.Errorf(resource.ErrUnavailable, "engine is reconciling", ""))
	}
	op := resource.Operation{ID: resource.NewID(resource.PrefixOperation, now), Key: req.Key, Principal: principal,
		Kind: kind, Target: req.Target, RequestHash: hash, State: resource.OpRunning, CreatedAt: now}
	a, aerr := m.decodeArgs(kind, req, version)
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
	refuse := func(aerr *resource.Error) Outcome {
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

	// Write-ahead, before the terminal service or the network is touched. The name check is in the same write, under
	// opMu and the store's lock, so of two creates of one name exactly one gets it.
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
		m.creating[op.Target.ID] = label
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
		log.Printf("resources: %s %s %s: the provider returned after %s (error %v, %v)", op.Kind, op.ID, op.Target.ID,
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

// One write checks the name, sets the label and records the operation, under opMu and the
// store's lock, so of two renames to one name exactly one gets it.
func (m *Manager) rename(op resource.Operation, label string, rawArgs json.RawMessage, refuse func(*resource.Error) Outcome) Outcome {
	now := op.CreatedAt
	var taken *resource.Error
	done := op
	done.State, done.FinishedAt = resource.OpSucceeded, &now
	err := m.update(func(st *state.State) error {
		i := st.Find(op.Target.ID)
		if i < 0 || st.Resources[i].Ref.Kind != op.Target.Kind {
			return resource.NotFound()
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

// Rebuilt from ForOperationRequest's fields, so what is validated is exactly what the engine acts on.
func (m *Manager) decodeArgs(kind resource.OpKind, req protocol.OperationRequest, version int) (args, *resource.Error) {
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
	// Below 8 the schema refuses sealed; from 8 a label in plain is refused here, so a page that
	// would show the control plane a name fails instead of leaking it.
	unseal := func(label, sealed string) (wire.SealedArgs, *resource.Error) {
		if version < wire.VersionLabels {
			return wire.SealedArgs{Label: label}, nil
		}
		if sealed == "" {
			return wire.SealedArgs{}, resource.Errorf(resource.ErrInvalidArgument, "the name must be sealed", "plain label on a labels session")
		}
		a, err := wire.OpenOperationArgs(m.cfg.LabelsKey, string(kind), req.Target.ID, req.Key, sealed)
		if errors.Is(err, protocol.ErrLabelsSealed) {
			return wire.SealedArgs{}, resource.Errorf(resource.ErrInvalidArgument, "the sealed name does not open", err.Error())
		}
		if err != nil {
			return wire.SealedArgs{}, resource.Errorf(resource.ErrInvalidArgument, "invalid arguments", err.Error())
		}
		return a, nil
	}
	switch d := v.(type) {
	case *wire.TerminalCreate:
		s, e := unseal(d.Args.Label, d.Args.Sealed)
		if e != nil {
			return args{}, e
		}
		if version >= wire.VersionLabels {
			d.Args.Label, d.Args.Cwd, d.Args.Sealed = s.Label, s.Cwd, ""
		}
		if err := resource.ValidateNewLabel(d.Args.Label); err != nil {
			return args{}, resource.AsError(err)
		}
		return args{tc: &d.Args}, nil
	case *wire.AppCreate:
		s, e := unseal(d.Args.Label, d.Args.Sealed)
		if e != nil {
			return args{}, e
		}
		d.Args.Label, d.Args.Sealed = s.Label, ""
		if err := resource.ValidateNewLabel(d.Args.Label); err != nil {
			return args{}, resource.AsError(err)
		}
		return args{ac: &d.Args}, nil
	case *wire.TerminalRename:
		s, e := unseal(d.Args.Label, d.Args.Sealed)
		if e != nil {
			return args{}, e
		}
		d.Args.Label, d.Args.Sealed = s.Label, ""
		if err := resource.ValidateNewLabel(d.Args.Label); err != nil {
			return args{}, resource.AsError(err)
		}
		return args{rn: &d.Args}, nil
	case *wire.AppRename:
		s, e := unseal(d.Args.Label, d.Args.Sealed)
		if e != nil {
			return args{}, e
		}
		d.Args.Label, d.Args.Sealed = s.Label, ""
		if err := resource.ValidateNewLabel(d.Args.Label); err != nil {
			return args{}, resource.AsError(err)
		}
		return args{rn: &d.Args}, nil
	case *wire.LabelsKey:
		return args{lk: &d.Args}, nil
	case *wire.ShareGrant:
		return args{sg: &d.Args}, nil
	case *wire.AppDiscover:
		return args{ad: &d.Args}, nil
	case *wire.MachineUpdate:
		return args{mu: &d.Args}, nil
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
