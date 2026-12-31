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
	// Asked twice: the first look takes up a secret the lock file asks for, and the second judges
	// after the secret was taken, so nothing is judged by a lock older than its secret.
	a.gate.Off()
	sl := a.verifier.Sealing()
	off := a.gate.Off()
	rh := protocol.RequestHash(raw)
	var admit func(protocol.OpenedOperation) error
	var given protocol.OperationRequest
	if !off {
		admit = func(o protocol.OpenedOperation) error {
			if o.Grant != nil {
				given = *o.Grant
				return a.clearGrant(given)
			}
			return a.gate.Operation(o, m.Lock)
		}
	}
	op, err := a.verifier.VerifyOperation(sl, []byte(m.Permit), raw, admit)
	if errors.Is(err, errShareGiven) {
		a.send(&wire.OperationResult{Envelope: env(), RequestID: m.ID, Key: given.Key, State: string(resource.OpSucceeded),
			Target: &wire.Ref{Kind: string(given.Target.Kind), ID: given.Target.ID}})
		return
	}
	if isLocked(err) {
		a.refuseLocked(m, err)
		return
	}
	if errors.Is(err, protocol.ErrRepeat) {
		a.answerAgain(m, rh)
		return
	}
	var re *protocol.RejectError
	if errors.As(err, &re) && re.Opened {
		if !a.replies.begin(rh) {
			a.answerAgain(m, rh)
			return
		}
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
	kind := op.Document().Kind
	share, machines := kind == protocol.ActShareGrant, resource.OpKind(kind).Links() && version >= wire.VersionMachines
	// With Lock off a share.grant is the control plane's, in the clear.
	grant := share && off
	// Two copies can pass the verifier at once; one of them runs.
	if !grant && !a.replies.begin(rh) {
		a.answerAgain(m, rh)
		return
	}
	if op.Document().Kind == protocol.ActLockStart {
		a.startLock(m, sl, raw, op, version)
		return
	}
	if !off {
		if e := a.ranBefore(op); e != nil {
			r := wire.OperationReply{Key: op.Document().Key, State: string(resource.OpFailed), Error: e.Wire()}
			if machines {
				r.Rev = a.accessRev()
			}
			a.answerSealed(m, sl, raw, r)
			return
		}
		if share && a.shorten(op) != nil {
			e := resource.Errorf(resource.ErrStateUnavailable, "the machine could not write the share's earlier end, so nothing changed", "")
			a.answerSealed(m, sl, raw, wire.OperationReply{Key: op.Document().Key, State: string(resource.OpFailed), Error: e.Wire()})
			return
		}
	}
	if h := a.cfg.hooks.beforeOpPolicyCheck; h != nil {
		h(op.Grant())
	}
	ctx := a.opsCtx
	if ctx == nil {
		ctx = context.Background()
	}
	r := a.cfg.Resources.ApplyOperation(ctx, op, version)
	if share && r.State == string(resource.OpSucceeded) && a.shared(op, sl.Binding.Epoch) != nil {
		r.State, r.OpID, r.Target = string(resource.OpFailed), "", nil
		r.Error = resource.Errorf(resource.ErrStateUnavailable, "the machine could not write the share down: a new one lets nobody in, and one it had ends when it did; give it again", "").Wire()
	}
	if machines {
		a.accessProven(op, sl.Binding.Epoch, &r)
	}
	if kind == protocol.ActServiceDelete && r.State == string(resource.OpSucceeded) {
		a.accessWithdrawn()
	}
	if grant {
		a.send(&wire.OperationResult{Envelope: env(), RequestID: m.ID, Key: r.Key, OpID: r.OpID, State: r.State,
			Target: r.Target, Error: r.Error})
		return
	}
	a.answerSealed(m, sl, raw, r)
}

// A request this machine took before: the answer it gave, or, while the operation still runs, the
// refusal signed by nobody. The browser does not take that for an answer and asks again, so what
// it gets in the end is how the operation ended.
func (a *Engine) answerAgain(m *wire.OperationRequestMsg, rh [32]byte) {
	res, ok := a.replies.get(rh)
	if !ok {
		a.logf("operation %s: sent again, and still running", m.ID)
		a.refuseClear(m, protocol.ReasonReplay)
		return
	}
	a.logf("operation %s: a request answered before, answered again", m.ID)
	res.Envelope, res.RequestID = env(), m.ID
	a.send(&res)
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

// Only the operation's end is kept to answer the request again with. One the operation log still
// has running, from before a restart, is looked up afresh each time.
func (a *Engine) answerSealed(m *wire.OperationRequestMsg, sl protocol.Sealing, raw []byte, r wire.OperationReply) {
	rh := protocol.RequestHash(raw)
	res, err := sealReply(sl, a.cfg.Key.Sign, raw, r)
	if err != nil {
		a.replies.forget(rh)
		a.logf("operation %s: the reply could not be sealed: %v", m.ID, err)
		return
	}
	if r.State == string(resource.OpRunning) {
		a.replies.forget(rh)
	} else {
		a.replies.put(rh, *res)
	}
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
// the same one, and the requests now running, which run no second time. Kept in memory only: after
// a restart a request sent again runs no second time past its end, and before it the operation log
// answers it by its key.
type replyLog struct {
	mu      sync.Mutex
	running map[[32]byte]struct{}
	m       map[[32]byte]wire.OperationResult
	order   [][32]byte
}

// A browser sends a request again for as long as it waits, a few minutes; this covers many more
// operations than run in that time.
const replyLogSize = 256

func newReplyLog() *replyLog {
	return &replyLog{running: map[[32]byte]struct{}{}, m: map[[32]byte]wire.OperationResult{}}
}

func (l *replyLog) Took(rh [32]byte) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.took(rh)
}

func (l *replyLog) took(k [32]byte) bool {
	_, running := l.running[k]
	_, answered := l.m[k]
	return running || answered
}

// Marks a request as running; false if it was taken before.
func (l *replyLog) begin(k [32]byte) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.took(k) {
		return false
	}
	l.running[k] = struct{}{}
	return true
}

// The request ended with no answer to keep: sent again, it is a new one.
func (l *replyLog) forget(k [32]byte) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.running, k)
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
	delete(l.running, k)
	if len(l.order) >= replyLogSize {
		delete(l.m, l.order[0])
		l.order = l.order[1:]
	}
	l.m[k] = r
	l.order = append(l.order, k)
}
