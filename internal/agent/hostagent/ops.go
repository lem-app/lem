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

package hostagent

import (
	"context"
	"errors"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// opNotFound is the error of every refused operation request: the same
// fixed text whatever the reason, which goes only into the audit-only
// reason member (ADR-0004 §6.3, §9).
var opNotFound = &wire.OpError{Code: "not_found", Message: "not found", Retryable: false}

// onOperation handles operation.request (ADR-0002 §8.2, ADR-0004 §9): the
// exact request bytes are hashed and the permit verified against that
// hash by ForOperationRequest before anything parses them; the agent then
// acts only on what that returned, with the args read by the contract's
// strict decoder from the same bytes.
func (a *Agent) onOperation(m *wire.OperationRequestMsg) {
	refuse := func(reason protocol.Reason) {
		a.send(&wire.OperationResult{
			Envelope: env(), RequestID: m.ID, State: "failed", Error: opNotFound, Reason: string(reason),
		})
	}
	raw, err := protocol.DecodeBase64URL(m.Request)
	if err != nil {
		refuse(protocol.ReasonMalformed)
		return
	}
	g, doc, err := a.verifier.ForOperationRequest([]byte(m.Permit), raw)
	if err != nil {
		var re *protocol.RejectError
		reason := protocol.ReasonMalformed
		if errors.As(err, &re) {
			reason = re.Reason
			a.logf("operation %s: permit refused: %s (%s)", m.ID, re.Reason, re.Detail)
		}
		refuse(reason)
		return
	}
	op := Operation{Key: doc.Key, Kind: doc.Kind, Target: doc.Target, RequestHash: protocol.RequestHash(raw)}
	v, err := wire.Decode(wire.ChanOperation, "", raw)
	if err != nil {
		a.send(&wire.OperationResult{
			Envelope: env(), RequestID: m.ID, Key: doc.Key, State: "failed",
			Error: &wire.OpError{Code: "invalid_argument", Message: "invalid argument"},
		})
		return
	}
	var key, kind string
	var target wire.Ref
	switch d := v.(type) {
	case *wire.TerminalCreate:
		key, kind, target, op.TerminalCreate = d.Key, d.Kind, d.Target, &d.Args
	case *wire.AppCreate:
		key, kind, target, op.AppCreate = d.Key, d.Kind, d.Target, &d.Args
	case *wire.TerminalStop:
		key, kind, target = d.Key, d.Kind, d.Target
	case *wire.AppDelete:
		key, kind, target = d.Key, d.Kind, d.Target
	}
	// The two readings of the same bytes must agree; the verified one is
	// what the operation uses.
	if key != doc.Key || protocol.Action(kind) != doc.Kind || target.Kind != string(doc.Target.Kind) || target.ID != doc.Target.ID {
		refuse(protocol.ReasonOperation)
		return
	}
	// AdmitOp step 1 (ADR-0004 §6.3; implementation notes N5): the policy
	// state is read again immediately before the operation runs.
	if h := a.cfg.hooks.beforeOpPolicyCheck; h != nil {
		h(g)
	}
	pol := a.cfg.Policy
	if pol.Revoked(g.PermitID) || g.PolicyEpoch < pol.PolicyEpochMax() {
		refuse(protocol.ReasonRevoked)
		return
	}
	if g.Principal != a.verifier.Owner() {
		refuse(protocol.ReasonPrincipal)
		return
	}
	ctx := a.opsCtx
	if ctx == nil {
		ctx = context.Background()
	}
	a.cfg.Resources.ApplyOperation(ctx, g, op, func(u OperationUpdate) {
		a.send(&wire.OperationResult{
			Envelope: env(), RequestID: m.ID, Key: doc.Key,
			OpID: u.OpID, State: u.State, Target: u.Target, Error: u.Error,
		})
	})
}
