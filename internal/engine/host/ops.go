// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// An operation runs only once a browser on this machine's roster signed for the exact sealed
// bytes with a counter this machine never took, and only then are the bytes opened. Every request
// gets exactly one answer, sealed under the machine's secret and signed with the machine key, so
// the control plane can neither read an answer nor make one, and every answer is one size. A
// refusal answers not_found inside the seal; the real code goes only to the audit-only reason.
func (a *Engine) onOperation(m *wire.OperationRequestMsg, version int) {
	raw := requestBytes(m)
	answer := func(r wire.OperationReply, reason protocol.Reason) { a.answerOperation(m, r, reason) }
	refuse := func(err error) {
		reason := protocol.ReasonMalformed
		var re *protocol.RejectError
		if errors.As(err, &re) {
			reason = re.Reason
			a.logf("operation %s: refused: %s (%s)", m.ID, re.Reason, re.Detail)
		} else {
			a.logf("operation %s: refused: %v", m.ID, err)
		}
		answer(wire.OperationReply{State: string(resource.OpFailed), Error: resource.NotFound().Wire()}, reason)
	}
	ev, err := opEvidence(m)
	if errors.Is(err, errNoProof) {
		// Only the control plane can have sent a request with no proof at all: its own, answered
		// in the clear, which tells it nothing it did not know.
		a.logf("operation %s: refused: no operation proof", m.ID)
		a.send(&wire.OperationResult{Envelope: env(), RequestID: m.ID, State: string(resource.OpFailed),
			Error: resource.NotFound().Wire(), Reason: string(protocol.ReasonDevice)})
		return
	}
	if err != nil {
		refuse(err)
		return
	}
	a.rosterChanged()
	op, err := a.verifier.VerifyOperationRequest([]byte(m.Permit), raw, ev)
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
	answer(a.cfg.Resources.ApplyOperation(ctx, op, version), "")
}

// The bytes the browser sealed, as relayed; what a reply is bound to, whatever they are.
func requestBytes(m *wire.OperationRequestMsg) []byte {
	raw, err := protocol.DecodeBase64URL(m.Request)
	if err != nil {
		return []byte(m.Request)
	}
	return raw
}

func (a *Engine) answerOperation(m *wire.OperationRequestMsg, r wire.OperationReply, reason protocol.Reason) {
	res, err := a.sealReply(requestBytes(m), r)
	if err != nil {
		a.logf("operation %s: the reply could not be sealed: %v", m.ID, err)
		return
	}
	res.RequestID, res.Reason = m.ID, string(reason)
	a.send(res)
}

var errNoProof = errors.New("no operation proof")

// Strict: all five or a refusal, never an operation without its proof.
func opEvidence(m *wire.OperationRequestMsg) (protocol.OpEvidence, error) {
	if m.DK == "" && m.DP == "" && m.RS == nil && m.RH == "" && m.Ctr == 0 && len(m.RC) == 0 {
		return protocol.OpEvidence{}, errNoProof
	}
	if m.DK == "" || m.DP == "" || m.RS == nil || m.RH == "" || m.Ctr == 0 {
		return protocol.OpEvidence{}, &protocol.RejectError{Reason: protocol.ReasonDevice, Detail: "an incomplete operation proof"}
	}
	ev, err := protocol.ParseDeviceEvidence(m.DK, m.DP, uint64(*m.RS), m.RH)
	if err == nil && len(m.RC) > 0 {
		raws := make([]json.RawMessage, len(m.RC))
		for i, e := range m.RC {
			raws[i] = json.RawMessage(e)
		}
		ev.Roster, err = protocol.ParseRoster(raws)
	}
	if err != nil {
		return protocol.OpEvidence{}, &protocol.RejectError{Reason: protocol.ReasonDevice, Detail: err.Error()}
	}
	return protocol.OpEvidence{DeviceEvidence: ev, Counter: m.Ctr}, nil
}

// The reply, sealed for the request it answers and signed with the machine key over both.
func (a *Engine) sealReply(request []byte, r wire.OperationReply) (*wire.OperationResult, error) {
	pt, err := json.Marshal(r)
	if err != nil {
		return nil, err
	}
	if err := wire.ValidateType("op_reply", pt); err != nil {
		return nil, err
	}
	b := a.verifier.Binding()
	sealed, err := a.secret.SealReply(b, request, pt)
	if err != nil {
		return nil, err
	}
	msg, err := protocol.SealedReplyMessage(b, request, sealed)
	if err != nil {
		return nil, err
	}
	return &wire.OperationResult{Envelope: env(), Sealed: protocol.EncodeBase64URL(sealed),
		Sig: protocol.EncodeBase64URL(a.cfg.Key.Sign(msg))}, nil
}
