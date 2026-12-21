// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/devicetest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const createDoc = `{"key":"key-1","kind":"terminal.create","target":{"kind":"machine","id":"m_test"},"args":{"label":"work","cols":80,"rows":24}}`

func (h *harness) binding() protocol.OpBinding {
	h.t.Helper()
	_, epoch, err := h.dir.MachineSecret()
	if err != nil {
		h.t.Fatal(err)
	}
	return protocol.OpBinding{CPOrigin: h.cp.origin, MachineID: testMachine, KeyVersion: 1, Epoch: epoch}
}

func (h *harness) secret() protocol.MachineSecret {
	h.t.Helper()
	km, _, err := h.dir.MachineSecret()
	if err != nil {
		h.t.Fatal(err)
	}
	return km
}

// doc as a browser that waits a minute seals it.
func (h *harness) ended(doc string) string {
	// Its own, not one in its arguments: share.grant's has one.
	if head, _, _ := strings.Cut(doc, `"args"`); strings.Contains(head, `"not_after"`) {
		return doc
	}
	end := time.Now().Add(time.Minute).UnixMilli()
	return strings.Replace(doc, `,"kind":`, fmt.Sprintf(`,"not_after":%d,"kind":`, end), 1)
}

// doc sealed as the owner's browser seals it.
func (h *harness) seal(doc string) []byte {
	h.t.Helper()
	r, err := h.secret().SealRequest(h.binding(), []byte(h.ended(doc)))
	if err != nil {
		h.t.Fatal(err)
	}
	return r
}

// d's proof for request at counter c.
func (h *harness) opProof(d *devicetest.Device, request []byte, c uint64) *wire.OperationRequestMsg {
	h.t.Helper()
	msg, err := protocol.OpProof{OpBinding: h.binding(), RequestHash: protocol.RequestHash(request), Device: d.ID,
		RosterSeq: d.Head.Seq, RosterHead: d.Head.Hash, Counter: c}.Encode()
	if err != nil {
		h.t.Fatal(err)
	}
	sig, err := protocol.SignP256(nil, d.Key, msg)
	if err != nil {
		h.t.Fatal(err)
	}
	rs := d.Head.Seq
	return &wire.OperationRequestMsg{Request: protocol.EncodeBase64URL(request), DK: protocol.EncodeBase64URL(d.ID[:]),
		DP: protocol.EncodeBase64URL(sig), RS: &rs, RH: protocol.EncodeBase64URL(d.Head.Hash[:]), Ctr: c}
}

func (h *harness) sendOp(m *wire.OperationRequestMsg) (requestID string) {
	m.Envelope = env()
	h.session().send(m)
	return m.ID
}

// The owner's browser's operation, as the control plane relays it.
func (h *harness) operation(doc string) (requestID string) {
	h.t.Helper()
	var d struct {
		Key string `json:"key"`
	}
	_ = json.Unmarshal([]byte(doc), &d)
	req := h.seal(doc)
	m := h.opProof(h.dev, req, h.ctr.Add(1))
	m.Permit = h.cp.opPermit(h.t, req, d.Key, nil)
	return h.sendOp(m)
}

// The owner's browser's operation and the one reply to it, opened.
func (h *harness) operateDoc(doc string) (*wire.OperationResult, wire.OperationReply) {
	h.t.Helper()
	var d struct {
		Key string `json:"key"`
	}
	_ = json.Unmarshal([]byte(doc), &d)
	req := h.seal(doc)
	m := h.opProof(h.dev, req, h.ctr.Add(1))
	m.Permit = h.cp.opPermit(h.t, req, d.Key, nil)
	h.sendOp(m)
	return h.replyTo(m)
}

func (h *harness) result(id string) *wire.OperationResult {
	h.t.Helper()
	return h.expect(func(v any) bool {
		m, ok := v.(*wire.OperationResult)
		return ok && m.RequestID == id
	}, "operation.result").(*wire.OperationResult)
}

// The one answer to request, as the browser checks it: signed by this machine for that request
// and the proof that sent it, and sealed for it.
func (h *harness) opened(m *wire.OperationRequestMsg, r *wire.OperationResult) wire.OperationReply {
	h.t.Helper()
	if r.Sealed == "" || r.State != "" || r.Error != nil || r.Key != "" {
		h.t.Fatalf("not a sealed reply: %+v", r)
	}
	sealed, err := protocol.DecodeBase64URL(r.Sealed)
	if err != nil {
		h.t.Fatal(err)
	}
	sig, err := protocol.DecodeBase64URL(r.Sig)
	if err != nil {
		h.t.Fatal(err)
	}
	request, _ := protocol.DecodeBase64URL(m.Request)
	dk, _ := protocol.DecodeBase64URL(m.DK)
	pub := h.key.Public()
	if len(dk) != 32 || !protocol.VerifySealedReply(pub[:], h.binding(), request, protocol.ReplyTo{Device: protocol.DeviceID(dk), Counter: m.Ctr}, sealed, sig) {
		h.t.Fatal("the reply is not the machine's")
	}
	pt, err := h.secret().OpenReply(h.binding(), request, sealed)
	if err != nil {
		h.t.Fatal(err)
	}
	if err := wire.ValidateType("op_reply", pt); err != nil {
		h.t.Fatal(err)
	}
	var out wire.OperationReply
	if err := json.Unmarshal(pt, &out); err != nil {
		h.t.Fatal(err)
	}
	return out
}

// The reply to a request sent with sendOp.
func (h *harness) replyTo(m *wire.OperationRequestMsg) (*wire.OperationResult, wire.OperationReply) {
	h.t.Helper()
	r := h.result(m.ID)
	return r, h.opened(m, r)
}

// A refusal before the counter: in the clear, one body whatever the cause, signed by nobody.
func (h *harness) refusedClear(r *wire.OperationResult) bool {
	return r.Sealed == "" && r.Sig == "" && r.State == "failed" && r.Error != nil && *r.Error == *resource.NotFound().Wire() &&
		r.Key == "" && r.OpID == "" && r.Target == nil
}

func TestOperationIsVerifiedAndRelayed(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	req := h.seal(createDoc)
	m := h.opProof(h.dev, req, 1)
	m.Permit = h.cp.opPermit(t, req, "key-1", nil)
	h.sendOp(m)
	r, reply := h.replyTo(m)
	if r.Reason != "" || reply.Key != "key-1" || reply.State != "succeeded" || reply.Error != nil || reply.OpID == "" || reply.Target == nil {
		t.Fatalf("%+v %+v", r, reply)
	}
	if len(r.Sealed) != base64.RawURLEncoding.EncodedLen(protocol.OpReplyLen) {
		t.Fatalf("a reply of %d characters", len(r.Sealed))
	}
	op := <-h.res.opsDone
	d := op.Document()
	if !op.Valid() || d.Key != "key-1" || d.Kind != protocol.ActTerminalCreate || d.Target != (protocol.Ref{Kind: protocol.KindMachine, ID: testMachine}) ||
		!strings.Contains(string(d.Args), `"label":"work"`) || !strings.Contains(string(op.Request()), `"label":"work"`) {
		t.Fatalf("façade got %+v %s", d, op.Request())
	}
}

// What a control plane can send in place of the browser's operation. Each refused before the
// counter is taken is answered in the clear, one body for all, which the browser does not take for
// an answer; each refused after it is answered sealed and signed, with no reason in the clear. None
// reaches the resource side.
func TestOperationRefusals(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	stopDoc := `{"key":"key-2","kind":"terminal.stop","target":{"kind":"terminal","id":"` + trmA + `"},"args":{}}`
	stop := h.seal(stopDoc)
	revoked := h.cp.opPermit(t, stop, "key-2", nil)
	h.session().send(&wire.PolicyRevoke{Envelope: env(), Epoch: 0, PermitIDs: []string{jtiOf(t, revoked)}})
	h.barrier()
	// One that ran: its permit and its counter are spent.
	create := h.seal(createDoc)
	ran := h.opProof(h.dev, create, 1)
	ran.Permit = h.cp.opPermit(t, create, "key-1", nil)
	h.sendOp(ran)
	h.replyTo(ran)
	<-h.res.opsDone
	h.ctr.Store(1)

	stranger := devicetest.NewKey()
	stranger.Head = h.dev.Head
	cases := []struct {
		name, reason string
		opened       bool
		msg          func() *wire.OperationRequestMsg
	}{
		{"altered bytes", "device", false, func() *wire.OperationRequestMsg {
			m := h.opProof(h.dev, create, h.ctr.Add(1))
			b := bytes.Clone(create)
			b[300] ^= 1
			m.Request, m.Permit = protocol.EncodeBase64URL(b), h.cp.opPermit(t, b, "key-1", nil)
			return m
		}},
		{"a counter spent on other bytes", "replay", false, func() *wire.OperationRequestMsg {
			other := h.seal(createDoc)
			m := h.opProof(h.dev, other, 1)
			m.Permit = h.cp.opPermit(t, other, "key-1", nil)
			return m
		}},
		{"a permit spent", "replay", false, func() *wire.OperationRequestMsg {
			m := h.opProof(h.dev, create, h.ctr.Add(1))
			m.Permit = ran.Permit
			return m
		}},
		{"a revoked permit", "revoked", false, func() *wire.OperationRequestMsg {
			m := h.opProof(h.dev, stop, h.ctr.Add(1))
			m.Permit = revoked
			return m
		}},
		{"a connection permit", "header", false, func() *wire.OperationRequestMsg {
			m := h.opProof(h.dev, create, h.ctr.Add(1))
			m.Permit, _, _ = h.cp.connPermit(t, protocol.Fingerprint{}, trmA, nil)
			return m
		}},
		{"a key not on the roster", "device", false, func() *wire.OperationRequestMsg {
			m := h.opProof(stranger, create, h.ctr.Add(1))
			m.Permit = h.cp.opPermit(t, create, "key-1", nil)
			return m
		}},
		{"a proof missing its counter", "device", false, func() *wire.OperationRequestMsg {
			m := h.opProof(h.dev, create, h.ctr.Add(1))
			m.Permit, m.Ctr = h.cp.opPermit(t, create, "key-1", nil), 0
			return m
		}},
		{"a request the control plane sealed", "device", false, func() *wire.OperationRequestMsg {
			var km protocol.MachineSecret
			km[0] = 9
			own, _ := km.SealRequest(h.binding(), []byte(h.ended(createDoc)))
			m := h.opProof(h.dev, create, h.ctr.Add(1))
			m.Request, m.Permit = protocol.EncodeBase64URL(own), h.cp.opPermit(t, own, "key-1", nil)
			return m
		}},
		{"key is not opk", "", true, func() *wire.OperationRequestMsg {
			m := h.opProof(h.dev, create, h.ctr.Add(1))
			m.Permit = h.cp.opPermit(t, create, "key-9", nil)
			return m
		}},
		// Refused for its scope, which says it was a share.grant: none of that leaves the seal.
		{"a share.grant the browser proved, on the machine", "", true, func() *wire.OperationRequestMsg {
			g := h.seal(`{"key":"key-3","kind":"share.grant","target":{"kind":"machine","id":"` + testMachine + `"},"args":{}}`)
			m := h.opProof(h.dev, g, h.ctr.Add(1))
			m.Permit = h.cp.opPermit(t, g, "key-3", nil)
			return m
		}},
	}
	for _, c := range cases {
		m := c.msg()
		h.sendOp(m)
		r := h.result(m.ID)
		if !c.opened {
			if !h.refusedClear(r) || r.Reason != c.reason {
				t.Errorf("%s: %+v", c.name, r)
			}
			continue
		}
		reply := h.opened(m, r)
		if reply.State != "failed" || reply.Error == nil || *reply.Error != *resource.NotFound().Wire() || reply.Key != "" || r.Reason != "" {
			t.Errorf("%s: %+v %+v", c.name, r.Reason, reply)
		}
	}
	h.barrier()
	select {
	case op := <-h.res.opsDone:
		t.Fatalf("a refused operation reached the façade: %+v", op.Document())
	default:
	}
}

// A browser that heard no answer sends the same request again, under the same proof: it gets the
// answer the machine gave, and the operation runs once. After a restart the machine remembers only
// the counter, and the browser hears nothing it could take for an answer.
func TestOperationSentAgainRunsOnce(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	req := h.seal(createDoc)
	m := h.opProof(h.dev, req, 3)
	m.Permit = h.cp.opPermit(t, req, "key-1", nil)
	h.sendOp(m)
	first, reply := h.replyTo(m)
	if reply.State != "succeeded" {
		t.Fatalf("%+v", reply)
	}
	<-h.res.opsDone
	again := *m
	again.Permit = h.cp.opPermit(t, req, "key-1", nil)
	h.sendOp(&again)
	second, reply2 := h.replyTo(&again)
	if second.Sealed != first.Sealed || second.Sig != first.Sig || reply2.OpID != reply.OpID {
		t.Fatal("sent again, answered differently")
	}
	h.barrier()
	select {
	case op := <-h.res.opsDone:
		t.Fatalf("sent again, ran again: %+v", op.Document())
	default:
	}
	h.restart()
	third := *m
	third.Permit = h.cp.opPermit(t, req, "key-1", nil)
	h.sendOp(&third)
	if r := h.result(third.ID); !h.refusedClear(r) || r.Reason != "replay" {
		t.Fatalf("after a restart: %+v", r)
	}
}

// A stop the control plane held back until after the end the browser sealed into it does not run;
// the browser hears that, signed. The same stop delivered in time runs, once.
func TestOperationHeldPastItsEndDoesNotRun(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	held := fmt.Sprintf(`{"key":"key-2","not_after":%d,"kind":"terminal.stop","target":{"kind":"terminal","id":"`+trmA+`"},"args":{}}`,
		time.Now().Add(-protocol.ClockTolerance-time.Second).UnixMilli())
	req := h.seal(held)
	m := h.opProof(h.dev, req, h.ctr.Add(1))
	m.Permit = h.cp.opPermit(t, req, "key-2", nil)
	h.sendOp(m)
	r, reply := h.replyTo(m)
	if reply.State != "failed" || reply.Error == nil || reply.Error.Code != "expired" || r.Reason != "" {
		t.Fatalf("held past its end: %+v %+v", r, reply)
	}
	h.barrier()
	select {
	case op := <-h.res.opsDone:
		t.Fatalf("a stop held past its end ran: %+v", op.Document())
	default:
	}
	inTime := `{"key":"key-4","kind":"terminal.stop","target":{"kind":"terminal","id":"` + trmA + `"},"args":{}}`
	if _, reply := h.operateDoc(inTime); reply.State != "succeeded" {
		t.Fatalf("in time: %+v", reply)
	}
	if op := <-h.res.opsDone; op.Document().Kind != protocol.ActTerminalStop {
		t.Fatalf("ran %+v", op.Document())
	}
}

// An operation with no proof at all can only be the control plane's own: refused in the clear.
func TestOperationWithoutProof(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	req := h.seal(createDoc)
	id := h.sendOp(&wire.OperationRequestMsg{Request: protocol.EncodeBase64URL(req), Permit: h.cp.opPermit(t, req, "key-1", nil)})
	r := h.result(id)
	if !h.refusedClear(r) || r.Reason != "device" {
		t.Fatalf("%+v", r)
	}
	h.barrier()
	select {
	case op := <-h.res.opsDone:
		t.Fatalf("an unproven operation ran: %+v", op.Document())
	default:
	}
}

// The counter is on disk: an engine that restarted refuses what the one before it ran.
func TestOperationCounterSurvivesRestart(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	req := h.seal(createDoc)
	m := h.opProof(h.dev, req, 7)
	m.Permit = h.cp.opPermit(t, req, "key-1", nil)
	h.sendOp(m)
	if _, reply := h.replyTo(m); reply.State != "succeeded" {
		t.Fatalf("%+v", reply)
	}
	<-h.res.opsDone
	h.restart()
	other := h.seal(createDoc)
	again := h.opProof(h.dev, other, 7)
	again.Permit = h.cp.opPermit(t, other, "key-1", nil)
	h.sendOp(again)
	if r := h.result(again.ID); !h.refusedClear(r) || r.Reason != "replay" {
		t.Fatalf("a counter replayed after a restart: %+v", r)
	}
}

// Only the version that carries the proof: an engine lists no version it would not serve.
func TestEngineOffersOnlyProvenVersions(t *testing.T) {
	for _, v := range supportedProto {
		if v != wire.Version && v < wire.VersionDeviceProof {
			t.Fatalf("version %d offered", v)
		}
	}
	if !slices.Contains(supportedProto, wire.VersionOperate) || supportedProto[len(supportedProto)-1] != wire.MaxVersion {
		t.Fatal("the operation proof's version, or the newest, is not offered")
	}
}

func jtiOf(t *testing.T, permit string) string {
	t.Helper()
	// The fake CP mints random jtis; read it back from the payload segment.
	segs := splitDots(permit)
	raw, err := protocol.DecodeBase64URL(segs[1])
	if err != nil {
		t.Fatal(err)
	}
	m, err := protocol.ParseStrictObject(raw)
	if err != nil {
		t.Fatal(err)
	}
	var jti string
	if err := json.Unmarshal(m["jti"], &jti); err != nil {
		t.Fatal(err)
	}
	return jti
}

func splitDots(s string) []string { return strings.Split(s, ".") }

// A browser restored from a backup counts from below the machine's window. Its proof verifies,
// so the machine tells it its count, signed for that request and proof, taking no counter and
// running nothing; counting past it, the browser's next sending runs. Without the proof it hears
// nothing it could take for an answer.
func TestRestoredBrowserCatchesUp(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	ahead := h.seal(createDoc)
	m := h.opProof(h.dev, ahead, 500)
	m.Permit = h.cp.opPermit(t, ahead, "key-1", nil)
	h.sendOp(m)
	if _, r := h.replyTo(m); r.State != "succeeded" {
		t.Fatalf("%+v", r)
	}
	<-h.res.opsDone

	doc := `{"key":"key-2","kind":"terminal.create","target":{"kind":"machine","id":"m_test"},"args":{"label":"again","cols":80,"rows":24}}`
	req := h.seal(doc)
	low := h.opProof(h.dev, req, 7)
	low.Permit = h.cp.opPermit(t, req, "key-2", nil)
	h.sendOp(low)
	r, reply := h.replyTo(low)
	if reply.State != "failed" || reply.Error == nil || reply.Error.Code != "counter_behind" || reply.CtrMax != 500 || reply.Key != "" || r.Reason != "" {
		t.Fatalf("a restored browser's operation: %+v %+v", r, reply)
	}
	// The same, with a proof by a key not on the roster: nothing signed.
	stranger := devicetest.NewKey()
	stranger.Head = h.dev.Head
	sm := h.opProof(stranger, req, 7)
	sm.Permit = h.cp.opPermit(t, req, "key-2", nil)
	h.sendOp(sm)
	if r := h.result(sm.ID); !h.refusedClear(r) {
		t.Fatalf("a stranger below the window: %+v", r)
	}
	h.barrier()
	select {
	case op := <-h.res.opsDone:
		t.Fatalf("an operation below the window ran: %+v", op.Document())
	default:
	}
	// Counting past the machine's count, the same document runs once.
	next := h.opProof(h.dev, req, reply.CtrMax+1)
	next.Permit = h.cp.opPermit(t, req, "key-2", nil)
	h.sendOp(next)
	if _, r := h.replyTo(next); r.State != "succeeded" {
		t.Fatalf("past the machine's count: %+v", r)
	}

	// Asking for the secret: told the count the same way, signed for the key it asked with.
	sr, priv := h.secretRequest(h.dev, 9)
	h.session().send(sr)
	res := h.secretResult(sr.ID)
	sig, _ := protocol.DecodeBase64URL(res.Sig)
	pub := h.key.Public()
	sb := protocol.SecretBinding{CPOrigin: h.cp.origin, MachineID: testMachine, KeyVersion: 1}
	if res.Sealed != "" || res.Reason != "" || res.CtrMax != 501 || !(protocol.SecretBehind{SecretBinding: sb, Key: [protocol.SecretKeyLen]byte(priv.PublicKey().Bytes()),
		Device: h.dev.ID, Counter: 9, Max: 501}).Verify(pub[:], sig) {
		t.Fatalf("a restored browser asking for the secret: %+v", res)
	}
	sr2, _ := h.secretRequest(h.dev, 502)
	h.session().send(sr2)
	if res := h.secretResult(sr2.ID); res.Sealed == "" {
		t.Fatalf("past the machine's count, the secret: %+v", res)
	}
}
