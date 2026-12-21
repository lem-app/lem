// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"context"
	"encoding/json"
	"errors"
	"sync"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// An operation runs only on the owner's permit for this machine, bound to the exact sealed bytes,
// and only then are the bytes opened. From there on every answer is sealed under the machine's
// secret and signed with the machine key over the request it answers, so the control plane can
// neither read an answer nor make one, and every answer is one size. Anything refused before the
// request is opened is answered in the clear, one body for every cause and signed by nobody,
// which a browser does not take for an answer: the control plane could have written it, and it
// keeps waiting. A refusal after it is sealed and says nothing in the clear, so the audit learns
// only what the control plane already saw. A browser that sends the same request again, because
// an answer did not reach it, gets the answer this machine gave it, and the operation runs once.
// The control plane's own share.grant comes in the clear and is answered in the clear.
func (a *Engine) onOperation(m *wire.OperationRequestMsg, version int) {
	raw := requestBytes(m)
	sl := a.verifier.Sealing()
	rh := protocol.RequestHash(raw)
	op, err := a.verifier.VerifyOperationRequest([]byte(m.Permit), raw)
	if errors.Is(err, protocol.ErrRepeat) {
		if res, ok := a.replies.get(rh); ok {
			a.logf("operation %s: a request answered before, answered again", m.ID)
			res.Envelope, res.RequestID = env(), m.ID
			a.send(&res)
			return
		}
		a.logf("operation %s: refused: a request taken before whose answer is no longer kept", m.ID)
		a.refuseClear(m, protocol.ReasonReplay)
		return
	}
	var re *protocol.RejectError
	if errors.As(err, &re) && re.Opened {
		a.refusal(m, err)
		e := resource.NotFound().Wire()
		if re.Reason == protocol.ReasonTime {
			e = &wire.OpError{Code: "expired", Message: "the request arrived after its end, or this machine's clock is off"}
		}
		a.answerSealed(m, sl, raw, wire.OperationReply{State: string(resource.OpFailed), Error: e})
		return
	}
	if err != nil {
		a.refuseClear(m, a.refusal(m, err))
		return
	}
	if h := a.cfg.hooks.beforeOpPolicyCheck; h != nil {
		h(op.Grant())
	}
	ctx := a.opsCtx
	if ctx == nil {
		ctx = context.Background()
	}
	r := a.cfg.Resources.ApplyOperation(ctx, op, version)
	if op.Document().Kind == protocol.ActShareGrant {
		a.send(&wire.OperationResult{Envelope: env(), RequestID: m.ID, Key: r.Key, OpID: r.OpID, State: r.State,
			Target: r.Target, Error: r.Error})
		return
	}
	a.answerSealed(m, sl, raw, r)
}

// Logs a refusal and gives its audit reason.
func (a *Engine) refusal(m *wire.OperationRequestMsg, err error) protocol.Reason {
	var re *protocol.RejectError
	if errors.As(err, &re) {
		a.logf("operation %s: refused: %s (%s)", m.ID, re.Reason, re.Detail)
		return re.Reason
	}
	a.logf("operation %s: refused: %v", m.ID, err)
	return protocol.ReasonMalformed
}

// The one body every refusal before the request is opened gets, and its audit reason, which says
// nothing the control plane did not send or could not see.
func (a *Engine) refuseClear(m *wire.OperationRequestMsg, reason protocol.Reason) {
	a.send(&wire.OperationResult{Envelope: env(), RequestID: m.ID, State: string(resource.OpFailed),
		Error: resource.NotFound().Wire(), Reason: string(reason)})
}

// The bytes the browser sealed, as relayed; what a reply is bound to, whatever they are.
func requestBytes(m *wire.OperationRequestMsg) []byte {
	raw, err := protocol.DecodeBase64URL(m.Request)
	if err != nil {
		return []byte(m.Request)
	}
	return raw
}

func (a *Engine) answerSealed(m *wire.OperationRequestMsg, sl protocol.Sealing, raw []byte, r wire.OperationReply) {
	res, err := sealReply(sl, a.cfg.Key.Sign, raw, r)
	if err != nil {
		a.logf("operation %s: the reply could not be sealed: %v", m.ID, err)
		return
	}
	a.replies.put(protocol.RequestHash(raw), *res)
	res.RequestID = m.ID
	a.send(res)
}

// The reply, sealed for the request it answers and signed with the machine key over both.
func sealReply(sl protocol.Sealing, sign func([]byte) []byte, request []byte, r wire.OperationReply) (*wire.OperationResult, error) {
	pt, err := json.Marshal(r)
	if err != nil {
		return nil, err
	}
	if err := wire.ValidateType("op_reply", pt); err != nil {
		return nil, err
	}
	sealed, err := sl.Secret.SealReply(sl.Binding, request, pt)
	if err != nil {
		return nil, err
	}
	msg, err := protocol.SealedReplyMessage(sl.Binding, request, sealed)
	if err != nil {
		return nil, err
	}
	return &wire.OperationResult{Envelope: env(), Sealed: protocol.EncodeBase64URL(sealed),
		Sig: protocol.EncodeBase64URL(sign(msg))}, nil
}

// The answers this machine gave, by the request hash, so a browser that sends a request again gets
// the same one. Kept in memory only: after a restart a request sent again runs no second time
// past its end, and before it the operation log answers it by its key.
type replyLog struct {
	mu    sync.Mutex
	m     map[[32]byte]wire.OperationResult
	order [][32]byte
}

// A browser sends a request again for as long as it waits, a few minutes; this covers many more
// operations than run in that time.
const replyLogSize = 256

func newReplyLog() *replyLog { return &replyLog{m: map[[32]byte]wire.OperationResult{}} }

func (l *replyLog) Took(rh [32]byte) bool {
	_, ok := l.get(rh)
	return ok
}

func (l *replyLog) get(k [32]byte) (wire.OperationResult, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	r, ok := l.m[k]
	return r, ok
}

func (l *replyLog) put(k [32]byte, r wire.OperationResult) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, ok := l.m[k]; ok {
		return
	}
	if len(l.order) >= replyLogSize {
		delete(l.m, l.order[0])
		l.order = l.order[1:]
	}
	l.m[k] = r
	l.order = append(l.order, k)
}
