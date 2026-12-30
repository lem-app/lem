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

// request as the control plane relays it, under the owner's permit for those bytes.
func (h *harness) opMsg(request []byte, key string) *wire.OperationRequestMsg {
	h.t.Helper()
	return &wire.OperationRequestMsg{Request: protocol.EncodeBase64URL(request), Permit: h.cp.opPermit(h.t, request, key, nil)}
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
	return h.sendOp(h.opMsg(h.seal(doc), d.Key))
}

// The owner's browser's operation and the one reply to it, opened.
func (h *harness) operateDoc(doc string) (*wire.OperationResult, wire.OperationReply) {
	h.t.Helper()
	var d struct {
		Key string `json:"key"`
	}
	_ = json.Unmarshal([]byte(doc), &d)
	m := h.opMsg(h.seal(doc), d.Key)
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
func (h *harness) opened(m *wire.OperationRequestMsg, r *wire.OperationResult) wire.OperationReply {
	h.t.Helper()
	return h.openedUnder(h.secret(), h.binding(), m, r)
}

// openedUnder is opened for a request sealed to a secret that may have been replaced since.
func (h *harness) openedUnder(km protocol.MachineSecret, bind protocol.OpBinding, m *wire.OperationRequestMsg, r *wire.OperationResult) wire.OperationReply {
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
	pub := h.key.Public()
	if !protocol.VerifySealedReply(pub[:], bind, request, sealed, sig) {
		h.t.Fatal("the reply is not the machine's")
	}
	pt, err := km.OpenReply(bind, request, sealed)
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

// A refusal before the request is opened: in the clear, one body whatever the cause, signed by nobody.
func (h *harness) refusedClear(r *wire.OperationResult) bool {
	return r.Sealed == "" && r.Sig == "" && r.State == "failed" && r.Error != nil && *r.Error == *resource.NotFound().Wire() &&
		r.Key == "" && r.OpID == "" && r.Target == nil
}

func TestOperationIsVerifiedAndRelayed(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	m := h.opMsg(h.seal(createDoc), "key-1")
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
	// The signature covers the request it answers: the control plane cannot hand this answer to
	// another request of the browser's.
	sealed, _ := protocol.DecodeBase64URL(r.Sealed)
	sig, _ := protocol.DecodeBase64URL(r.Sig)
	pub := h.key.Public()
	if protocol.VerifySealedReply(pub[:], h.binding(), h.seal(createDoc), sealed, sig) {
		t.Fatal("the answer verified for another request")
	}
}

// What a control plane can send in place of the browser's operation. Each refused before the
// request is opened is answered in the clear, one body for all, which the browser does not take
// for an answer; each refused after it is answered sealed and signed, with no reason in the clear.
// None reaches the resource side.
func TestOperationRefusals(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	stopDoc := `{"key":"key-2","kind":"terminal.stop","target":{"kind":"terminal","id":"` + trmA + `"},"args":{}}`
	stop := h.seal(stopDoc)
	revoked := h.cp.opPermit(t, stop, "key-2", nil)
	h.session().send(&wire.PolicyRevoke{Envelope: env(), Epoch: 0, PermitIDs: []string{jtiOf(t, revoked)}})
	h.barrier()
	// One that ran: its permit is spent.
	create := h.seal(createDoc)
	ran := h.opMsg(create, "key-1")
	h.sendOp(ran)
	h.replyTo(ran)
	<-h.res.opsDone

	fresh := h.seal(createDoc)
	cases := []struct {
		name, reason string
		opened       bool
		msg          func() *wire.OperationRequestMsg
	}{
		{"bytes other than the permit's", "operation", false, func() *wire.OperationRequestMsg {
			m := h.opMsg(fresh, "key-1")
			b := bytes.Clone(fresh)
			b[300] ^= 1
			m.Request = protocol.EncodeBase64URL(b)
			return m
		}},
		{"a permit spent", "replay", false, func() *wire.OperationRequestMsg {
			m := h.opMsg(fresh, "key-1")
			m.Permit = ran.Permit
			return m
		}},
		{"a revoked permit", "revoked", false, func() *wire.OperationRequestMsg {
			m := h.opMsg(stop, "key-2")
			m.Permit = revoked
			return m
		}},
		{"a connection permit", "header", false, func() *wire.OperationRequestMsg {
			m := h.opMsg(fresh, "key-1")
			m.Permit, _, _ = h.cp.connPermit(t, protocol.Fingerprint{}, trmA, nil)
			return m
		}},
		{"a guest's permit", "principal", false, func() *wire.OperationRequestMsg {
			return &wire.OperationRequestMsg{Request: protocol.EncodeBase64URL(fresh), Permit: h.cp.opPermit(t, fresh, "key-1",
				func(c *protocol.OperationClaims) { c.Subject = guestSub })}
		}},
		{"an update in the clear, as an older engine takes it", "scope", false, func() *wire.OperationRequestMsg {
			doc := []byte(fmt.Sprintf(`{"key":"key-5","kind":"machine.update","target":{"kind":"machine","id":"%s"},"args":{"version":"9.9.9"}}`, testMachine))
			return &wire.OperationRequestMsg{Request: protocol.EncodeBase64URL(doc), Permit: h.cp.opPermit(t, doc, "key-5",
				func(c *protocol.OperationClaims) { c.Action = protocol.ActMachineUpdate })}
		}},
		{"a document in the clear under the owner's permit", "size", false, func() *wire.OperationRequestMsg {
			doc := []byte(h.ended(createDoc))
			return h.opMsg(doc, "key-1")
		}},
		{"a request the control plane sealed", "", true, func() *wire.OperationRequestMsg {
			var km protocol.MachineSecret
			km[0] = 9
			own, _ := km.SealRequest(h.binding(), []byte(h.ended(createDoc)))
			return h.opMsg(own, "key-1")
		}},
		{"key is not opk", "", true, func() *wire.OperationRequestMsg {
			return h.opMsg(h.seal(createDoc), "key-9")
		}},
		// Refused for its kind, which says it was a share.grant: none of that leaves the seal.
		{"a sealed share.grant", "", true, func() *wire.OperationRequestMsg {
			return h.opMsg(h.seal(`{"key":"key-3","kind":"share.grant","target":{"kind":"terminal","id":"`+trmA+`"},"args":{}}`), "key-3")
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

// A browser that heard no answer sends the same request again under a new permit: it gets the
// answer the machine gave, and the operation runs once. Only a new permit can carry it: the one
// that ran is spent.
func TestOperationSentAgainRunsOnce(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	req := h.seal(createDoc)
	m := h.opMsg(req, "key-1")
	h.sendOp(m)
	first, reply := h.replyTo(m)
	if reply.State != "succeeded" {
		t.Fatalf("%+v", reply)
	}
	<-h.res.opsDone
	again := h.opMsg(req, "key-1")
	h.sendOp(again)
	second, reply2 := h.replyTo(again)
	if second.Sealed != first.Sealed || second.Sig != first.Sig || reply2.OpID != reply.OpID {
		t.Fatal("sent again, answered differently")
	}
	spent := *again
	spent.Envelope = wire.Envelope{}
	h.sendOp(&spent)
	if r := h.result(spent.ID); !h.refusedClear(r) || r.Reason != "replay" {
		t.Fatalf("a spent permit: %+v", r)
	}
	h.barrier()
	select {
	case op := <-h.res.opsDone:
		t.Fatalf("sent again, ran again: %+v", op.Document())
	default:
	}
}

// The browser asks again while the operation runs, and the answer to the first asking is lost: the
// one it asked again for is no answer, and the next asking gets how the operation ended. It runs
// once. An update is one more: its start takes long enough for the browser to ask again.
func TestOperationSentAgainWhileItRuns(t *testing.T) {
	parallel(t)
	update := fmt.Sprintf(`{"key":"key-1","kind":"machine.update","target":{"kind":"machine","id":"%s"},"args":{"version":"9.9.9"}}`, testMachine)
	for name, doc := range map[string]string{"terminal.create": createDoc, "machine.update": update} {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t, harnessOpts{})
			block := make(chan struct{})
			h.res.mu.Lock()
			h.res.block = block
			h.res.mu.Unlock()
			req := h.seal(doc)
			lost := h.opMsg(req, "key-1")
			h.sendOp(lost)
			waitUntil(t, "the operation to run", func() bool {
				h.res.mu.Lock()
				defer h.res.mu.Unlock()
				return len(h.res.ops) == 1
			})
			again := h.opMsg(req, "key-1")
			h.sendOp(again)
			if r := h.result(again.ID); !h.refusedClear(r) || r.Reason != "replay" {
				t.Fatalf("sent again while it runs: %+v", r)
			}
			close(block)
			<-h.res.opsDone
			first, _ := h.replyTo(lost)
			last := h.opMsg(req, "key-1")
			h.sendOp(last)
			r, reply := h.replyTo(last)
			if reply.State != "succeeded" || r.Sealed != first.Sealed || r.Sig != first.Sig {
				t.Fatalf("sent again once it ended: %+v", reply)
			}
			h.res.mu.Lock()
			defer h.res.mu.Unlock()
			if len(h.res.ops) != 1 {
				t.Fatalf("ran %d times", len(h.res.ops))
			}
		})
	}
}

// After a restart the operation log may still have the operation running: that is said, and not
// kept as the answer, so the next asking gets the end.
func TestRunningIsNotKeptAsTheAnswer(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	h.res.mu.Lock()
	h.res.answers = []wire.OperationReply{{Key: "key-1", OpID: "op_01J0000000000000000000000E", State: "running"}}
	h.res.mu.Unlock()
	req := h.seal(createDoc)
	for _, want := range []string{"running", "succeeded", "succeeded"} {
		m := h.opMsg(req, "key-1")
		h.sendOp(m)
		if _, reply := h.replyTo(m); reply.State != want {
			t.Fatalf("answered %s, want %s", reply.State, want)
		}
	}
}

func TestReplyLogKeepsWhatRuns(t *testing.T) {
	l := newReplyLog()
	running := [32]byte{0xff}
	if !l.begin(running) || l.begin(running) || !l.Took(running) {
		t.Fatal("a request begins once")
	}
	for i := range replyLogSize + 1 {
		k := [32]byte{byte(i), byte(i >> 8), 1}
		l.begin(k)
		l.put(k, wire.OperationResult{})
	}
	if !l.Took(running) || l.Took([32]byte{0, 0, 1}) {
		t.Fatal("the oldest answer goes, never a request still running")
	}
	l.forget(running)
	if !l.begin(running) {
		t.Fatal("one that ended with nothing to keep does not begin again")
	}
}

// A stop the control plane held back until after the end the browser sealed into it does not run;
// the browser hears that, signed. The same stop delivered in time runs, once.
func TestOperationHeldPastItsEndDoesNotRun(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	held := fmt.Sprintf(`{"key":"key-2","not_after":%d,"kind":"terminal.stop","target":{"kind":"terminal","id":"`+trmA+`"},"args":{}}`,
		time.Now().Add(-protocol.ClockTolerance-time.Second).UnixMilli())
	m := h.opMsg(h.seal(held), "key-2")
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

// The control plane's own grant of a share comes in the clear, as it builds it, and is answered
// in the clear: on a session that carries sharing, for a terminal the machine has.
func TestShareGrantInTheClear(t *testing.T) {
	parallel(t)
	grant := func(h *harness, res string) *wire.OperationRequestMsg {
		doc := []byte(fmt.Sprintf(`{"key":"key-g","kind":"share.grant","target":{"kind":"terminal","id":"%s"},"not_after":%d,"args":{}}`,
			res, time.Now().Add(time.Minute).UnixMilli()))
		return &wire.OperationRequestMsg{Request: protocol.EncodeBase64URL(doc), Permit: h.cp.opPermit(t, doc, "key-g",
			func(c *protocol.OperationClaims) { c.Action, c.Resource = protocol.ActShareGrant, res })}
	}
	h := newHarness(t, harnessOpts{cp: sharingCP})
	m := grant(h, trmA)
	h.sendOp(m)
	r := h.result(m.ID)
	if r.Sealed != "" || r.Sig != "" || r.State != "succeeded" || r.Key != "key-g" || r.Reason != "" {
		t.Fatalf("the grant: %+v", r)
	}
	if op := <-h.res.opsDone; op.Document().Kind != protocol.ActShareGrant || op.Document().Target.ID != trmA {
		t.Fatalf("ran %+v", op.Document())
	}
	missing := grant(h, "trm_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ")
	h.sendOp(missing)
	if r := h.result(missing.ID); !h.refusedClear(r) || r.Reason != "resource" {
		t.Fatalf("a terminal the machine lacks: %+v", r)
	}

	dark := newHarness(t, harnessOpts{cp: func(cp *fakeCP) { cp.helloAckProto = wire.Version }})
	dm := grant(dark, trmA)
	dark.sendOp(dm)
	if r := dark.result(dm.ID); !dark.refusedClear(r) || r.Reason != "scope" {
		t.Fatalf("a grant on a session without sharing: %+v", r)
	}
	dark.barrier()
	select {
	case op := <-dark.res.opsDone:
		t.Fatalf("a refused grant ran: %+v", op.Document())
	case op := <-h.res.opsDone:
		t.Fatalf("a refused grant ran: %+v", op.Document())
	default:
	}
}

// An engine lists only the versions it serves: the first, the sealed one, Lock's, the names', that of a lock's own names, that of the terminals' restart, that of the list's permit and that of the copy of a lock.
func TestEngineOffersItsVersions(t *testing.T) {
	if fmt.Sprint(supportedProto) != fmt.Sprint([]int{wire.Version, wire.VersionSealed, wire.VersionLock, wire.VersionNames, wire.VersionLockNames, wire.VersionTerminals, wire.VersionSessionsList, wire.VersionLockCopy}) ||
		wire.VersionSealed != 10 || wire.VersionLock != 11 || wire.VersionNames != 12 || wire.VersionLockNames != 13 || wire.VersionTerminals != 14 || wire.VersionSessionsList != 15 || wire.VersionLockCopy != 16 {
		t.Fatalf("offered %v", supportedProto)
	}
}

// hello is frozen and holds 8 versions, so the engine that offers one more leaves another out.
func TestHelloHasRoomForTheNewestVersion(t *testing.T) {
	offered := slices.Clone(supportedProto)
	if !slices.Contains(offered, wire.NewestOffered) {
		offered = append(offered, wire.NewestOffered)
	}
	hello := &wire.Hello{Envelope: env(), EngineVersion: "1.0.0", Proto: offered, MachineID: "m_1", StateID: "AAAAAAAAAAAAAAAAAAAAAA",
		Capabilities: []wire.Capability{}}
	if _, err := wire.Encode(wire.ChanControl, hello); err != nil {
		t.Fatalf("hello with %v: %v", offered, err)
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

// What the terminals lack goes to a control plane that knows the member, and to no earlier one.
func TestSnapshotSaysWhatTheTerminalsLack(t *testing.T) {
	parallel(t)
	for _, proto := range []int{wire.VersionLockNames, wire.VersionTerminals} {
		h := newHarness(t, harnessOpts{cp: func(cp *fakeCP) { cp.helloAckProto = proto },
			res: func(r *fakeResources) { r.lack = []string{"agents"} }})
		s := h.expect(func(v any) bool { _, ok := v.(*wire.InventorySnapshot); return ok }, "a snapshot").(*wire.InventorySnapshot)
		if s.V != proto || (proto >= wire.VersionTerminals) != slices.Equal(s.TerminalsLack, []string{"agents"}) {
			t.Errorf("at %d: v %d, lacks %q", proto, s.V, s.TerminalsLack)
		}
	}
}
