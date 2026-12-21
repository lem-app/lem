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

// An operation runs only once a browser on this machine's roster signed for the exact sealed
// bytes with a counter this machine never took, and only then are the bytes opened. From there on
// every answer is sealed under the machine's secret and signed with the machine key over the
// request and the proof that sent it, so the control plane can neither read an answer nor make
// one, and every answer is one size. Anything refused before the counter is taken is answered in
// the clear, one body for every cause and signed by nobody, which a browser does not take for an
// answer: the control plane could have written it, and it keeps waiting. A refusal after it is
// sealed and says nothing in the clear, so the audit learns only what the control plane already
// saw. A browser that sends the same request again, because an answer did not reach it, gets the
// answer this machine gave it, and the operation runs once.
func (a *Engine) onOperation(m *wire.OperationRequestMsg, version int) {
	raw := requestBytes(m)
	ev, err := opEvidence(m)
	if errors.Is(err, errNoProof) {
		a.logf("operation %s: refused: no operation proof", m.ID)
		a.refuseClear(m, protocol.ReasonDevice)
		return
	}
	if err != nil {
		a.refuseClear(m, a.refusal(m, err))
		return
	}
	a.rosterChanged()
	// Entries the browser holds past this machine's head are taken first, a removal among them
	// with its new secret, so the request is judged and answered under the secret that follows them.
	a.roster.Offered(ev.Roster)
	to := protocol.ReplyTo{Device: ev.Device, Counter: ev.Counter}
	key := replyKey{to: to, rh: protocol.RequestHash(raw)}
	op, sl, err := a.verifier.VerifyOperationRequestSealing([]byte(m.Permit), raw, ev)
	if errors.Is(err, protocol.ErrRepeat) {
		if res, ok := a.replies.get(key); ok {
			a.logf("operation %s: a request answered before, answered again", m.ID)
			res.Envelope, res.RequestID = env(), m.ID
			a.send(&res)
			return
		}
		a.logf("operation %s: refused: a request taken before whose answer is no longer kept", m.ID)
		a.refuseClear(m, protocol.ReasonReplay)
		return
	}
	// Signed, so only the machine can say it; bound to this request and proof like every answer;
	// kept nowhere, since nothing was taken or run.
	var behind *protocol.CounterBehind
	if errors.As(err, &behind) {
		a.logf("operation %s: the counter of %s is behind this machine's (%d): told so", m.ID, ev.Device.Fingerprint(), behind.Max)
		res, err := sealReply(sl, a.cfg.Key.Sign, raw, to, wire.OperationReply{State: string(resource.OpFailed),
			Error: &wire.OpError{Code: "counter_behind", Message: "this browser's operation counter is behind this machine's"}, CtrMax: behind.Max})
		if err != nil {
			a.logf("operation %s: the reply could not be sealed: %v", m.ID, err)
			return
		}
		res.RequestID = m.ID
		a.send(res)
		return
	}
	var re *protocol.RejectError
	if errors.As(err, &re) && re.Opened {
		a.refusal(m, err)
		e := resource.NotFound().Wire()
		if re.Reason == protocol.ReasonTime {
			e = &wire.OpError{Code: "expired", Message: "the request arrived after its end, or this machine's clock is off"}
		}
		a.answerSealed(m, sl, raw, key, wire.OperationReply{State: string(resource.OpFailed), Error: e})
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
	a.answerSealed(m, sl, raw, key, a.cfg.Resources.ApplyOperation(ctx, op, version))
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

// The one body every refusal before the counter gets, and its audit reason, which says nothing
// the control plane did not send or could not see.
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

func (a *Engine) answerSealed(m *wire.OperationRequestMsg, sl protocol.Sealing, raw []byte, k replyKey, r wire.OperationReply) {
	res, err := sealReply(sl, a.cfg.Key.Sign, raw, k.to, r)
	if err != nil {
		a.logf("operation %s: the reply could not be sealed: %v", m.ID, err)
		return
	}
	a.replies.put(k, *res)
	res.RequestID = m.ID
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

// The reply, sealed for the request it answers and signed with the machine key over both and the
// proof that sent it.
func sealReply(sl protocol.Sealing, sign func([]byte) []byte, request []byte, to protocol.ReplyTo, r wire.OperationReply) (*wire.OperationResult, error) {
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
	msg, err := protocol.SealedReplyMessage(sl.Binding, request, to, sealed)
	if err != nil {
		return nil, err
	}
	return &wire.OperationResult{Envelope: env(), Sealed: protocol.EncodeBase64URL(sealed),
		Sig: protocol.EncodeBase64URL(sign(msg))}, nil
}

type replyKey struct {
	to protocol.ReplyTo
	rh [32]byte
}

// The answers this machine gave, so a browser that sends a request again gets the same one. Kept
// in memory only: after a restart the counter refuses the request, and the browser hears nothing
// it could mistake for an answer.
type replyLog struct {
	mu    sync.Mutex
	m     map[replyKey]wire.OperationResult
	order []replyKey
}

// A browser sends a request again for as long as it waits, a few minutes; this covers many more
// operations than run in that time.
const replyLogSize = 256

func newReplyLog() *replyLog { return &replyLog{m: map[replyKey]wire.OperationResult{}} }

func (l *replyLog) Took(d protocol.DeviceID, c uint64, rh [32]byte) bool {
	_, ok := l.get(replyKey{to: protocol.ReplyTo{Device: d, Counter: c}, rh: rh})
	return ok
}

func (l *replyLog) get(k replyKey) (wire.OperationResult, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	r, ok := l.m[k]
	return r, ok
}

func (l *replyLog) put(k replyKey, r wire.OperationResult) {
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
