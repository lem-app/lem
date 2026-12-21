// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/devicetest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const createDoc = `{"key":"key-1","kind":"terminal.create","target":{"kind":"machine","id":"m_test"},"args":{"label":"work","cols":80,"rows":24}}`

func (h *harness) binding() protocol.OpBinding {
	return protocol.OpBinding{CPOrigin: h.cp.origin, MachineID: testMachine, KeyVersion: 1}
}

func (h *harness) secret() protocol.MachineSecret {
	h.t.Helper()
	km, err := h.dir.MachineSecret()
	if err != nil {
		h.t.Fatal(err)
	}
	return km
}

// doc sealed as the owner's browser seals it.
func (h *harness) seal(doc string) []byte {
	h.t.Helper()
	r, err := h.secret().SealRequest(h.binding(), []byte(doc))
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

// The one answer to request, as the browser checks it: signed by this machine for that request,
// and sealed for it.
func (h *harness) opened(request []byte, r *wire.OperationResult) wire.OperationReply {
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
	pub := h.key.Public()
	if !protocol.VerifySealedReply(pub[:], h.binding(), request, sealed, sig) {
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
	req, _ := protocol.DecodeBase64URL(m.Request)
	return r, h.opened(req, r)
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
		!strings.Contains(string(d.Args), `"label":"work"`) || string(op.Request()) != createDoc {
		t.Fatalf("façade got %+v %s", d, op.Request())
	}
}

// What a control plane can send in place of the browser's operation: each is answered with the
// same sealed not_found, and none reaches the resource side.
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
		msg          func() *wire.OperationRequestMsg
	}{
		{"altered bytes", "device", func() *wire.OperationRequestMsg {
			m := h.opProof(h.dev, create, h.ctr.Add(1))
			b := bytes.Clone(create)
			b[300] ^= 1
			m.Request, m.Permit = protocol.EncodeBase64URL(b), h.cp.opPermit(t, b, "key-1", nil)
			return m
		}},
		{"a counter spent", "replay", func() *wire.OperationRequestMsg {
			m := h.opProof(h.dev, create, 1)
			m.Permit = h.cp.opPermit(t, create, "key-1", nil)
			return m
		}},
		{"a permit spent", "replay", func() *wire.OperationRequestMsg {
			m := h.opProof(h.dev, create, h.ctr.Add(1))
			m.Permit = ran.Permit
			return m
		}},
		{"a revoked permit", "revoked", func() *wire.OperationRequestMsg {
			m := h.opProof(h.dev, stop, h.ctr.Add(1))
			m.Permit = revoked
			return m
		}},
		{"key is not opk", "operation", func() *wire.OperationRequestMsg {
			m := h.opProof(h.dev, create, h.ctr.Add(1))
			m.Permit = h.cp.opPermit(t, create, "key-9", nil)
			return m
		}},
		{"a connection permit", "header", func() *wire.OperationRequestMsg {
			m := h.opProof(h.dev, create, h.ctr.Add(1))
			m.Permit, _, _ = h.cp.connPermit(t, protocol.Fingerprint{}, trmA, nil)
			return m
		}},
		{"a key not on the roster", "device", func() *wire.OperationRequestMsg {
			m := h.opProof(stranger, create, h.ctr.Add(1))
			m.Permit = h.cp.opPermit(t, create, "key-1", nil)
			return m
		}},
		{"a proof missing its counter", "device", func() *wire.OperationRequestMsg {
			m := h.opProof(h.dev, create, h.ctr.Add(1))
			m.Permit, m.Ctr = h.cp.opPermit(t, create, "key-1", nil), 0
			return m
		}},
		{"a request the control plane sealed", "device", func() *wire.OperationRequestMsg {
			var km protocol.MachineSecret
			km[0] = 9
			own, _ := km.SealRequest(h.binding(), []byte(createDoc))
			m := h.opProof(h.dev, create, h.ctr.Add(1))
			m.Request, m.Permit = protocol.EncodeBase64URL(own), h.cp.opPermit(t, own, "key-1", nil)
			return m
		}},
	}
	for _, c := range cases {
		m := c.msg()
		h.sendOp(m)
		r := h.result(m.ID)
		req, _ := protocol.DecodeBase64URL(m.Request)
		reply := h.opened(req, r)
		if reply.State != "failed" || reply.Error == nil || *reply.Error != *resource.NotFound().Wire() || reply.Key != "" || r.Reason != c.reason {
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

// An operation with no proof at all can only be the control plane's own: refused in the clear.
func TestOperationWithoutProof(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	req := h.seal(createDoc)
	id := h.sendOp(&wire.OperationRequestMsg{Request: protocol.EncodeBase64URL(req), Permit: h.cp.opPermit(t, req, "key-1", nil)})
	r := h.result(id)
	if r.Sealed != "" || r.State != "failed" || r.Error == nil || *r.Error != *resource.NotFound().Wire() || r.Reason != "device" {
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
	again := h.opProof(h.dev, req, 7)
	again.Permit = h.cp.opPermit(t, req, "key-1", nil)
	h.sendOp(again)
	r, reply := h.replyTo(again)
	if reply.State != "failed" || r.Reason != "replay" {
		t.Fatalf("a counter replayed after a restart: %+v %+v", r, reply)
	}
}

// Only the version that carries the proof: an engine lists no version it would not serve.
func TestEngineOffersOnlyProvenVersions(t *testing.T) {
	for _, v := range supportedProto {
		if v != wire.Version && v < wire.VersionDeviceProof {
			t.Fatalf("version %d offered", v)
		}
	}
	if supportedProto[len(supportedProto)-1] != wire.VersionOperate {
		t.Fatal("the operation proof's version is not offered")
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
