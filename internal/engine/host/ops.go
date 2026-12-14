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

package host

import (
	"context"
	"errors"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The permit is verified against the hash of the exact request bytes before anything parses them.
// Every refusal answers not_found; the real code goes only to the audit-only reason.
func (a *Engine) onOperation(m *wire.OperationRequestMsg, version int) {
	refuse := func(err error) {
		r := wire.OperationResult{RequestID: m.ID, State: "failed", Error: resource.NotFound().Wire(), Reason: string(protocol.ReasonMalformed)}
		var re *protocol.RejectError
		if errors.As(err, &re) {
			r.Reason = string(re.Reason)
			a.logf("operation %s: permit refused: %s (%s)", m.ID, re.Reason, re.Detail)
		}
		r.Envelope = env()
		a.send(&r)
	}
	raw, err := protocol.DecodeBase64URL(m.Request)
	if err != nil {
		refuse(err)
		return
	}
	op, err := a.verifier.VerifyOperationRequest([]byte(m.Permit), raw)
	if err != nil {
		refuse(err)
		return
	}
	if h := a.cfg.hooks.beforeOpPolicyCheck; h != nil {
		h(op.Grant())
	}
	ctx := a.opsCtx
	if ctx == nil {
		ctx = context.Background()
	}
	final := a.cfg.Resources.ApplyOperation(ctx, op, version, m.ID, func(r wire.OperationResult) {
		r.Envelope = env()
		a.send(&r)
	})
	final.Envelope = env()
	a.send(&final)
}
